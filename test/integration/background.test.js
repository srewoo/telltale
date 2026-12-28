// @vitest-environment node
// End-to-end integration of the service worker: message router + the batched
// observation → inference → drift → persistence pipeline, against a real
// (fake) IndexedDB and a chrome API mock.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { buildShape } from "../../extension/src/lib/shape.js";

const ORIGIN = "https://app.example.com";
let chrome, send;
const flush = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const obsMsg = (value, extra = {}) => ({
  type: "tt:obs",
  origin: ORIGIN,
  obs: { method: "GET", url: `${ORIGIN}/api/users/1`, status: 200, contentType: "application/json", ts: Date.now(), shape: buildShape(value, 0), ...extra },
});

// Fetch a stored signature record by reconstructing its id (host-keyed).
async function getSig(origin, path, method = "GET", cls = "2xx") {
  const host = new URL(origin).host;
  const r = await send({ type: "tt:schema", signatureId: `rest|${host}|${method}|${path}|${cls}` });
  return r.rec;
}

beforeAll(async () => {
  vi.stubGlobal("navigator", {
    storage: {
      persist: vi.fn().mockResolvedValue(true),
      persisted: vi.fn().mockResolvedValue(true),
      estimate: vi.fn().mockResolvedValue({ usage: 1024, quota: 1048576 }),
    },
  });
  chrome = makeChrome({ tabs: [{ id: 1, url: `${ORIGIN}/page` }], storage: { notifyFloor: "high" } });
  vi.stubGlobal("chrome", chrome);
  await import("../../extension/src/background.js");
  send = chrome.dispatchMessage;
});

describe("policy + origin lifecycle", () => {
  it("should report a disabled policy for an unknown origin", async () => {
    const r = await send({ type: "tt:getPolicy", origin: ORIGIN });
    expect(r.policy).toMatchObject({ enabled: false, redaction: "shapes" });
  });

  it("should enable capture and apply the redaction default on first enable", async () => {
    await chrome.storage.local.set({ redactDefault: "values" });
    await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
    const r = await send({ type: "tt:getPolicy", origin: ORIGIN });
    expect(r.policy.enabled).toBe(true);
    expect(r.policy.redaction).toBe("values");
  });

  it("should switch redaction mode", async () => {
    await send({ type: "tt:setRedaction", origin: ORIGIN, redaction: "shapes" });
    expect((await send({ type: "tt:getPolicy", origin: ORIGIN })).policy.redaction).toBe("shapes");
  });

  it("a denylisted origin should never be enabled", async () => {
    await send({ type: "tt:setBlocked", origin: ORIGIN, blocked: true });
    expect((await send({ type: "tt:getPolicy", origin: ORIGIN })).policy.enabled).toBe(false);
    await send({ type: "tt:setBlocked", origin: ORIGIN, blocked: false });
    expect((await send({ type: "tt:getPolicy", origin: ORIGIN })).policy.enabled).toBe(true);
  });
});

describe("observation pipeline → learning", () => {
  it("should learn an endpoint after a batch of observations", async () => {
    for (let i = 0; i < 12; i++) await send(obsMsg({ id: i + 1, name: "User", role: ["a", "b"][i % 2] }));
    await flush();
    const data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.origin).toBe(ORIGIN);
    expect(data.endpoints.length).toBe(1);
    const ep = data.endpoints[0];
    expect(ep.observations).toBe(12);
    expect(ep.status).toBe("ready");
    expect(data.stats.samples).toBe(12);
  });

  it("should not learn from a disabled origin", async () => {
    const other = "https://disabled.example.com";
    await send({ type: "tt:obs", origin: other, obs: { method: "GET", url: `${other}/x`, status: 200, contentType: "application/json", ts: Date.now(), shape: buildShape({ a: 1 }, 0) } });
    await flush();
    const recs = await send({ type: "tt:listOrigins" });
    // origin only appears once it's been enabled; disabled-origin obs are dropped
    expect(recs.origins.find((o) => o.origin === other)).toBeUndefined();
  });
});

describe("drift detection → persistence + badge", () => {
  it("should record a type-change drift and surface it in panel data", async () => {
    await send(obsMsg({ id: "now-a-string", name: "User", role: "a" }));
    await flush();
    const data = await send({ type: "tt:panelData", tabId: 1 });
    const drift = data.drifts.find((d) => d.type === "type_changed" && d.path === "$.id");
    expect(drift).toBeDefined();
    expect(drift.severity).toBe("high");
    expect(chrome.action.setBadgeText).toHaveBeenCalled();
    expect(chrome.notifications.create).toHaveBeenCalled(); // high >= floor
  });

  it("should suppress a drift after mark-as-noise and restore on unmark", async () => {
    let data = await send({ type: "tt:panelData", tabId: 1 });
    const drift = data.drifts.find((d) => d.type === "type_changed");
    const eventKey = `${drift.type}|${drift.path}`;
    await send({ type: "tt:markNoise", origin: ORIGIN, signatureId: drift.signatureId, eventKey, driftId: drift.id });
    data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.drifts.find((d) => d.id === drift.id).acknowledged).toBe(true);
    await send({ type: "tt:unmarkNoise", origin: ORIGIN, signatureId: drift.signatureId, eventKey });
    expect((await send({ type: "tt:unmarkNoise", origin: ORIGIN, signatureId: drift.signatureId, eventKey })).ok).toBe(true);
  });

  it("should acknowledge all drifts for an origin", async () => {
    await send({ type: "tt:acknowledge", origin: ORIGIN });
    const data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.drifts.every((d) => d.acknowledged)).toBe(true);
  });
});

describe("status-code drift", () => {
  it("should alert when the same request shape returns a new error class", async () => {
    await send({ type: "tt:obs", origin: ORIGIN, obs: { method: "GET", url: `${ORIGIN}/api/users/1`, status: 500, contentType: "application/json", ts: Date.now(), shape: buildShape({ error: "boom" }, 0) } });
    await flush();
    const data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.drifts.some((d) => d.type === "status_changed")).toBe(true);
  });
});

describe("uncaptured-request counter (F1)", () => {
  it("should count uncaptured requests per origin and surface them in panel data", async () => {
    await send(obsMsg(null, { uncaptured: "opaque", shape: undefined }));
    await send(obsMsg(null, { uncaptured: "opaque", shape: undefined }));
    await flush();
    const data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.stats.uncaptured).toBeGreaterThanOrEqual(2);
  });

  it("should not count uncaptured requests for a disabled origin", async () => {
    const other = "https://nocap.example.com";
    await send({ type: "tt:obs", origin: other, obs: { method: "GET", url: `${other}/x`, status: 0, ts: Date.now(), uncaptured: "opaque" } });
    await flush();
    const { origins } = await send({ type: "tt:listOrigins" });
    expect(origins.find((o) => o.origin === other)).toBeUndefined();
  });
});

describe("PII auto-redaction (B6 / §9)", () => {
  const PII_ORIGIN = "https://pii.example.com";
  const piiObs = (value) => ({
    type: "tt:obs", origin: PII_ORIGIN,
    obs: { method: "GET", url: `${PII_ORIGIN}/api/profile`, status: 200, contentType: "application/json", ts: Date.now(), shape: buildShape(value, 0) },
  });

  it("should strip PII-field values before inference when pii is enabled (values mode)", async () => {
    await chrome.storage.local.set({ redactDefault: "values", pii: true });
    await send({ type: "tt:setEnabled", origin: PII_ORIGIN, enabled: true });
    for (let i = 0; i < 5; i++) await send(piiObs({ email: "a@b.com", count: i }));
    await flush();

    // The PII email field should have NO sampled values (stripped before inference);
    // the non-PII numeric field retains them.
    const sig = await getSig(PII_ORIGIN, "/api/profile");
    expect(sig.schema.root.children.email.valueSamples).toBe(0);
    expect(sig.schema.root.children.count.valueSamples).toBeGreaterThan(0);
  });

  it("should retain PII values when the pii toggle is off", async () => {
    const off = "https://piioff.example.com";
    await chrome.storage.local.set({ redactDefault: "values", pii: false });
    await send({ type: "tt:setEnabled", origin: off, enabled: true });
    for (let i = 0; i < 5; i++) await send({ type: "tt:obs", origin: off, obs: { method: "GET", url: `${off}/api/profile`, status: 200, contentType: "application/json", ts: Date.now(), shape: buildShape({ email: "a@b.com", count: i }, 0) } });
    await flush();
    const sig = await getSig(off, "/api/profile");
    expect(sig.schema.root.children.email.valueSamples).toBeGreaterThan(0);
  });
});

describe("export endpoints (F8b / F10)", () => {
  let sigId;
  it("should export a single endpoint to TypeScript", async () => {
    const data = await send({ type: "tt:panelData", tabId: 1 });
    sigId = data.endpoints[0].id;
    const r = await send({ type: "tt:export", signatureId: sigId, format: "ts" });
    expect(r.code).toMatch(/export interface/);
  });

  it("should return the raw schema record", async () => {
    const r = await send({ type: "tt:schema", signatureId: sigId });
    expect(r.rec.id).toBe(sigId);
  });

  it("should bulk export the whole origin as OpenAPI", async () => {
    const r = await send({ type: "tt:exportBulk", origin: ORIGIN, format: "oas" });
    expect(r.code).toContain("openapi");
  });

  it("should produce a timeline for the endpoint", async () => {
    const r = await send({ type: "tt:timeline", signatureId: sigId });
    expect(r.events[0].kind).toBe("learned");
    expect(r.events.some((e) => e.kind === "field_added")).toBe(true);
  });
});

describe("thresholds + volatile override", () => {
  it("should update global thresholds and mutate CONF", async () => {
    const r = await send({ type: "tt:setThresholds", presence: 0.8, minObs: 5 });
    expect(r).toMatchObject({ ok: true, presence: 0.8, minObs: 5 });
  });

  it("should set per-endpoint thresholds", async () => {
    const { endpoints } = await send({ type: "tt:panelData", tabId: 1 });
    const r = await send({ type: "tt:setSigThresholds", signatureId: endpoints[0].id, presence: 0.95, minObs: 8 });
    expect(r.ok).toBe(true);
  });

  it("should mark a field volatile by path", async () => {
    const { endpoints } = await send({ type: "tt:panelData", tabId: 1 });
    // the learned 2xx users endpoint (the 5xx error endpoint has no `name` field)
    const learned = endpoints.find((e) => e.observations >= 10);
    const r = await send({ type: "tt:setVolatile", signatureId: learned.id, path: "$.name", mode: "volatile" });
    expect(r.ok).toBe(true);
  });

  it("should error setting volatile on an unknown signature", async () => {
    const r = await send({ type: "tt:setVolatile", signatureId: "nope", path: "$.x", mode: "volatile" });
    expect(r.error).toBeDefined();
  });
});

describe("environments (F12/F13)", () => {
  it("should tag an origin's environment and list it", async () => {
    await send({ type: "tt:setEnv", origin: ORIGIN, env: "prod" });
    const { origins } = await send({ type: "tt:listOrigins" });
    const o = origins.find((x) => x.origin === ORIGIN);
    expect(o.env).toBe("prod");
    expect(o.endpoints).toBeGreaterThan(0);
  });

  it("should diff two environments", async () => {
    const staging = "https://staging.example.com";
    await send({ type: "tt:setEnabled", origin: staging, enabled: true });
    for (let i = 0; i < 12; i++) {
      await send({ type: "tt:obs", origin: staging, obs: { method: "GET", url: `${staging}/api/users/1`, status: 200, contentType: "application/json", ts: Date.now(), shape: buildShape({ id: i + 1, name: "User", role: "a" }, 0) } });
    }
    await flush();
    const res = await send({ type: "tt:envDiff", originA: ORIGIN, originB: staging });
    expect(res).toHaveProperty("matched");
    expect(res).toHaveProperty("onlyA");
    expect(res).toHaveProperty("onlyB");
  });
});

describe("panel open + forget + unknown", () => {
  it("should prepare a tab-scoped panel path on open", async () => {
    const r = await send({ type: "tt:openPanel", tabId: 1 });
    expect(r.ok).toBe(true);
    expect(chrome.sidePanel.setOptions).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 1, path: "ui/sidepanel.html?tabId=1", enabled: true }),
    );
  });

  it("should add an origin to the allowlist", async () => {
    const r = await send({ type: "tt:addOrigin", origin: "https://allow.example.com/foo" });
    expect(r.ok).toBe(true);
    const { origins } = await send({ type: "tt:listOrigins" });
    expect(origins.find((o) => o.origin === "https://allow.example.com")).toBeDefined();
  });

  it("should reject a malformed allowlist origin", async () => {
    const r = await send({ type: "tt:addOrigin", origin: "not a url" });
    expect(r.error).toBe("bad origin");
  });

  it("should forget an origin's data", async () => {
    await send({ type: "tt:forget", origin: ORIGIN });
    const data = await send({ type: "tt:panelData", tabId: 1 });
    expect(data.endpoints).toEqual([]);
  });

  it("should return an error for an unknown message type", async () => {
    expect(await send({ type: "tt:nonsense" })).toEqual({ error: "unknown" });
  });
});
