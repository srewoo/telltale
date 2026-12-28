// @vitest-environment node
// End-to-end worker behaviour for the v1.1 contract features: pinned baselines
// (the self-poisoning fix), OpenAPI conformance, request-side drift, query-aware
// identity, WebSocket/gRPC endpoints, and drift de-duplication.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { buildShape } from "../../extension/src/lib/shape.js";

const ORIGIN = "https://app.example.com";
const HOST = "app.example.com";
let chrome, send;
const flush = (ms = 150) => new Promise((r) => setTimeout(r, ms));

const obs = (value, extra = {}) => ({
  type: "tt:obs", origin: ORIGIN,
  obs: { method: "GET", url: `${ORIGIN}/api/users`, status: 200, contentType: "application/json",
    ts: Date.now(), shape: buildShape(value, 0), ...extra },
});
const feed = async (value, n, extra) => { for (let i = 0; i < n; i++) await send(obs(value, extra)); await flush(); };
const sigId = (path, method = "GET", q = "") => `rest|${HOST}|${method}|${path}${q ? `|?${q}` : ""}|2xx`;
const openDrifts = async () => (await send({ type: "tt:panelData", tabId: 1 })).drifts.filter((d) => !d.acknowledged);
const clearDrifts = () => send({ type: "tt:acknowledge", origin: ORIGIN });

const GOOD = { id: 1, name: "Ada", active: true };

beforeAll(async () => {
  vi.stubGlobal("navigator", { storage: {
    persist: vi.fn().mockResolvedValue(true),
    persisted: vi.fn().mockResolvedValue(true),
    estimate: vi.fn().mockResolvedValue({ usage: 1024, quota: 1048576 }),
  } });
  chrome = makeChrome({ tabs: [{ id: 1, url: `${ORIGIN}/page` }], storage: { notifyFloor: "off", ttAutoBackup: false } });
  vi.stubGlobal("chrome", chrome);
  await import("../../extension/src/background.js");
  send = chrome.dispatchMessage;
  await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
  await send({ type: "tt:setRedaction", origin: ORIGIN, redaction: "values" });
});

// ---------------------------------------------------------------------------
describe("pinned baselines end-to-end", () => {
  it("should refuse to pin an endpoint with nothing learned", async () => {
    const r = await send({ type: "tt:pinBaseline", signatureId: sigId("/api/nothing") });
    expect(r.error).toMatch(/nothing learned/);
  });

  it("should pin the current contract and report it on the endpoint", async () => {
    await feed(GOOD, 15);
    const r = await send({ type: "tt:pinBaseline", signatureId: sigId("/api/users") });
    expect(r.ok).toBe(true);
    expect(r.baseline.observations).toBeGreaterThanOrEqual(15);
    const panel = await send({ type: "tt:panelData", tabId: 1 });
    expect(panel.endpoints.find((e) => e.id === sigId("/api/users")).pinned).toBe(true);
    expect(panel.stats.baselines).toBe(1);
  });

  it("should keep flagging a break long after the learned schema has absorbed it", async () => {
    // THE bug this feature exists to fix: without a baseline, the broken shape
    // becomes the contract and the alert stops.
    await clearDrifts();
    // Two separate batches, so recurrence across batches is exercised (within a
    // batch the pipeline already collapses repeats).
    await feed({ id: 1, active: true }, 30);             // `name` gone…
    await feed({ id: 1, active: true }, 30);             // …and gone again
    const drifts = await openDrifts();
    const vsBaseline = drifts.filter((d) => d.vs === "baseline" && d.path === "$.name");
    expect(vsBaseline).toHaveLength(1);
    expect(vsBaseline[0].type).toBe("field_disappeared");
    expect(vsBaseline[0].severity).toBe("high");
    // …and it is still being observed, not a stale row from the first batch.
    expect(vsBaseline[0].count).toBeGreaterThan(1);
  });

  it("should collapse a recurring violation into one row with a count", async () => {
    const before = await openDrifts();
    const prevCount = before.find((d) => d.path === "$.name" && d.vs === "baseline").count;
    await feed({ id: 1, active: true }, 30);
    const after = await openDrifts();
    expect(after.length).toBe(before.length);             // no new rows
    expect(after.find((d) => d.path === "$.name" && d.vs === "baseline").count).toBe(prevCount + 1);
  });

  it("should report how far the learned schema has drifted from approval", async () => {
    const r = await send({ type: "tt:baselineDiff", signatureId: sigId("/api/users") });
    expect(r.source).toBe("pinned");
    // The key still exists in the learned schema (it was seen 15× before the
    // break), so the finding is a collapse in PRESENCE, not an absent key.
    expect(r.divergences.find((d) => d.path === "$.name")).toMatchObject({ kind: "no_longer_reliable" });
  });

  it("should stop reporting baseline drift once unpinned", async () => {
    await send({ type: "tt:unpinBaseline", signatureId: sigId("/api/users") });
    await clearDrifts();
    await feed({ id: 1, active: true }, 20);
    expect((await openDrifts()).filter((d) => d.vs === "baseline")).toHaveLength(0);
    expect((await send({ type: "tt:baselineDiff", signatureId: sigId("/api/users") })).error).toMatch(/no baseline/);
  });

  it("should list baselines for an origin", async () => {
    await send({ type: "tt:pinBaseline", signatureId: sigId("/api/users") });
    const r = await send({ type: "tt:listBaselines", origin: ORIGIN });
    expect(r.baselines.map((b) => b.id)).toContain(sigId("/api/users"));
    await send({ type: "tt:unpinBaseline", signatureId: sigId("/api/users") });
  });
});

// ---------------------------------------------------------------------------
describe("request-side inference and drift", () => {
  const post = (body, resp = { ok: true }, extra = {}) => ({
    type: "tt:obs", origin: ORIGIN,
    obs: { method: "POST", url: `${ORIGIN}/api/orders`, status: 200, contentType: "application/json",
      ts: Date.now(), shape: buildShape(resp, 0), reqShape: buildShape(body, 0), ...extra },
  });

  it("should learn a request schema and expose it for export", async () => {
    for (let i = 0; i < 15; i++) await send(post({ sku: `SKU-${i}`, qty: 2 }));
    await flush();
    const panel = await send({ type: "tt:panelData", tabId: 1 });
    const ep = panel.endpoints.find((e) => e.id === sigId("/api/orders", "POST"));
    expect(ep.hasRequestSchema).toBe(true);
    const code = (await send({ type: "tt:export", signatureId: ep.id, format: "ts", which: "request" })).code;
    expect(code).toMatch(/sku: string;/);
    expect(code).toMatch(/qty: number;/);
  });

  it("should keep request and response exports separate", async () => {
    const id = sigId("/api/orders", "POST");
    const req = (await send({ type: "tt:export", signatureId: id, format: "ts", which: "request" })).code;
    const res = (await send({ type: "tt:export", signatureId: id, format: "ts", which: "response" })).code;
    expect(req).toMatch(/sku/);
    expect(res).not.toMatch(/sku/);
    expect(res).toMatch(/ok/);
  });

  it("should explain itself when no request body was ever observed", async () => {
    const code = (await send({ type: "tt:export", signatureId: sigId("/api/users"), format: "ts", which: "request" })).code;
    expect(code).toMatch(/no JSON request body/);
  });

  it("should detect a type change in the request body, tagged as request-side", async () => {
    await clearDrifts();
    await send(post({ sku: "SKU-x", qty: "2" }));        // qty became a string
    await flush();
    const d = (await openDrifts()).find((x) => x.side === "request" && x.path === "$.qty");
    expect(d).toMatchObject({ type: "type_changed", before: "integer", after: "string" });
  });

  it("should rate a vanished request field lower than a vanished response field", async () => {
    await clearDrifts();
    await send(post({ sku: "SKU-y" }));                  // client stopped sending qty
    await flush();
    const d = (await openDrifts()).find((x) => x.side === "request" && x.path === "$.qty" && x.type === "field_disappeared");
    expect(d.severity).toBe("medium");                    // response-side would be high
  });

  it("should keep request and response findings on the same path distinct", async () => {
    await clearDrifts();
    await send(post({ sku: "SKU-z", qty: 2, extra: 1 }, { ok: true, extra: 1 }));
    await flush();
    const news = (await openDrifts()).filter((d) => d.type === "new_field" && d.path === "$.extra");
    expect(news.map((d) => d.side || "response").sort()).toEqual(["request", "response"]);
  });
});

// ---------------------------------------------------------------------------
describe("query-aware endpoint identity", () => {
  it("should split discriminator values into separate endpoints", async () => {
    await feed({ users: [{ id: 1 }] }, 3, { url: `${ORIGIN}/api/search?type=user` });
    await feed({ orders: [{ ref: "x" }] }, 3, { url: `${ORIGIN}/api/search?type=order` });
    const ids = (await send({ type: "tt:panelData", tabId: 1 })).endpoints.map((e) => e.id);
    expect(ids).toContain(sigId("/api/search", "GET", "type=user"));
    expect(ids).toContain(sigId("/api/search", "GET", "type=order"));
  });

  it("should NOT split paging variants", async () => {
    await feed({ page: 1 }, 3, { url: `${ORIGIN}/api/list?page=1` });
    await feed({ page: 2 }, 3, { url: `${ORIGIN}/api/list?page=2` });
    const eps = (await send({ type: "tt:panelData", tabId: 1 })).endpoints
      .filter((e) => e.path === "/api/list");
    expect(eps).toHaveLength(1);
    expect(eps[0].observations).toBe(6);
  });

  it("should let the user reconfigure discriminators, and persist the choice", async () => {
    const r = await send({ type: "tt:setDiscriminators", list: ["flavour", "TYPE"] });
    expect(r.list).toEqual(["flavour", "type"]);
    expect(chrome.storage.local._dump().ttDiscriminators).toEqual(["flavour", "type"]);
    expect((await send({ type: "tt:getDiscriminators" })).list).toEqual(["flavour", "type"]);
  });
});

// ---------------------------------------------------------------------------
describe("WebSocket and gRPC endpoints in the worker", () => {
  it("should learn one endpoint per WebSocket message type", async () => {
    const frame = (msgType, value) => ({
      type: "tt:obs", origin: ORIGIN,
      obs: { method: "WS", url: `wss://${HOST}/feed`, status: 200, contentType: "application/json",
        ts: Date.now(), shape: buildShape(value, 0), ws: { path: "/feed", dir: "in", msgType } },
    });
    for (let i = 0; i < 12; i++) await send(frame("type:tick", { type: "tick", px: 1.5 }));
    for (let i = 0; i < 12; i++) await send(frame("type:trade", { type: "trade", qty: 3 }));
    await flush();
    const eps = (await send({ type: "tt:panelData", tabId: 1 })).endpoints.filter((e) => e.kind === "websocket");
    expect(eps).toHaveLength(2);
    expect(eps.map((e) => e.label).sort()).toEqual(["WS ▾ /feed · type:tick", "WS ▾ /feed · type:trade"]);
  });

  it("should detect drift on a WebSocket message shape", async () => {
    await clearDrifts();
    await send({ type: "tt:obs", origin: ORIGIN, obs: { method: "WS", url: `wss://${HOST}/feed`,
      status: 200, contentType: "application/json", ts: Date.now(),
      shape: buildShape({ type: "tick", px: "1.5" }, 0), ws: { path: "/feed", dir: "in", msgType: "type:tick" } } });
    await flush();
    expect((await openDrifts()).find((d) => d.path === "$.px"))
      .toMatchObject({ type: "type_changed", after: "string" });
  });

  it("should learn a gRPC method as its own endpoint", async () => {
    const call = (value) => ({ type: "tt:obs", origin: ORIGIN,
      obs: { method: "POST", url: `${ORIGIN}/pkg.Users/Get`, status: 200,
        contentType: "application/grpc-web+proto", ts: Date.now(),
        shape: buildShape(value, 0), grpc: { path: "/pkg.Users/Get", frames: 1 } } });
    for (let i = 0; i < 12; i++) await send(call({ 1: 5, 2: "Ada" }));
    await flush();
    const ep = (await send({ type: "tt:panelData", tabId: 1 })).endpoints.find((e) => e.kind === "grpc");
    expect(ep.label).toBe("gRPC /pkg.Users/Get");
    expect(ep.observations).toBe(12);
  });
});

// ---------------------------------------------------------------------------
describe("OpenAPI conformance end-to-end", () => {
  const spec = {
    openapi: "3.1.0",
    info: { title: "Users API", version: "1" },
    paths: {
      "/api/users": { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: {
        type: "object", required: ["id", "name", "active"], properties: {
          id: { type: "integer" }, name: { type: "string" }, active: { type: "boolean" },
        } } } } } } } },
      "/api/never-called": { get: { responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object" } } } } } } },
    },
  };

  it("should reject a spec it cannot use, with a reason", async () => {
    expect((await send({ type: "tt:importSpec", origin: ORIGIN, text: "openapi: 3.1.0" })).error).toMatch(/JSON/);
    expect((await send({ type: "tt:specReport", origin: ORIGIN })).error).toMatch(/no spec imported/);
  });

  it("should import a spec and surface it on the panel", async () => {
    const r = await send({ type: "tt:importSpec", origin: ORIGIN, text: JSON.stringify(spec) });
    expect(r).toMatchObject({ ok: true, endpoints: 2, title: "Users API" });
    expect((await send({ type: "tt:panelData", tabId: 1 })).spec).toMatchObject({ title: "Users API", endpoints: 2 });
  });

  it("should report where the spec and real traffic disagree", async () => {
    // Traffic currently returns {id, active} — `name` was dropped earlier in
    // this file, so the spec's required `name` is a real finding.
    const r = await send({ type: "tt:specReport", origin: ORIGIN });
    const users = r.matched.find((m) => m.signatureId === sigId("/api/users"));
    expect(users.divergences.find((d) => d.path === "$.name"))
      .toMatchObject({ kind: "declared_required_but_often_missing" });
    expect(r.onlyInSpec.map((x) => x.label)).toContain("GET /api/never-called");
    expect(r.summary.undocumented).toBeGreaterThan(0);   // /api/orders, /api/search, …
  });

  it("should set aside non-REST endpoints instead of calling them undocumented", async () => {
    const r = await send({ type: "tt:specReport", origin: ORIGIN });
    expect(r.skipped.map((s) => s.kind).sort()).toEqual(["grpc", "websocket", "websocket"]);
  });

  it("should adopt the spec as the approved baseline for the endpoints it describes", async () => {
    const r = await send({ type: "tt:pinSpecBaselines", origin: ORIGIN });
    expect(r).toMatchObject({ ok: true, pinned: 1, declared: 2 });
    const b = (await send({ type: "tt:listBaselines", origin: ORIGIN })).baselines[0];
    expect(b).toMatchObject({ id: sigId("/api/users"), source: "spec" });
  });

  it("should then report traffic that violates the SPEC, not just the learned schema", async () => {
    await clearDrifts();
    await feed({ id: 1, active: true, undocumentedField: "surprise" }, 5);
    const drifts = await openDrifts();
    const missing = drifts.find((d) => d.vs === "baseline" && d.path === "$.name");
    const extra = drifts.find((d) => d.vs === "baseline" && d.path === "$.undocumentedField");
    expect(missing).toMatchObject({ type: "field_disappeared", baselineSource: "spec" });
    expect(extra).toMatchObject({ type: "new_field", severity: "medium" });
  });

  it("should forget a spec on request", async () => {
    await send({ type: "tt:forgetSpec", origin: ORIGIN });
    expect((await send({ type: "tt:specReport", origin: ORIGIN })).error).toMatch(/no spec/);
    expect((await send({ type: "tt:panelData", tabId: 1 })).spec).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe("storage durability via the worker", () => {
  it("should report health, backup state and eviction status", async () => {
    const h = await send({ type: "tt:storageHealth" });
    expect(h.level).toBe("ok");
    expect(h.eviction.lost).toBe(false);
  });

  it("should make and restore a backup on demand", async () => {
    const made = await send({ type: "tt:makeBackup" });
    expect(made.ok).toBe(true);
    expect(made.endpoints).toBeGreaterThan(0);
    const restored = await send({ type: "tt:restoreBackup" });
    // Additive by default, so everything is already present.
    expect(restored.ok).toBe(true);
    expect(restored.skipped).toBe(made.endpoints);
  });

  it("should export a restorable snapshot", async () => {
    const { snapshot } = await send({ type: "tt:exportSnapshot" });
    expect(snapshot.signatures.length).toBeGreaterThan(0);
    // Must be JSON-safe: this is what the download button writes to disk.
    expect(() => JSON.stringify(snapshot)).not.toThrow();
    expect(JSON.parse(JSON.stringify(snapshot)).signatures[0].schema.root.$distinct).toBeDefined();
  });

  it("should not raise a data-loss alarm after a deliberate forget", async () => {
    await send({ type: "tt:forget", origin: ORIGIN });
    expect((await send({ type: "tt:storageHealth" })).eviction.lost).toBe(false);
  });
});
