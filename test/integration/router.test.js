// Who may ask the worker for what, and what a website can and cannot achieve.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { makeChrome, siteSender, pageSender } from "../helpers/chrome-mock.js";
import { buildShape } from "../../extension/src/lib/shape.js";
import * as db from "../../extension/src/lib/db.js";
import { expiredRows, MAX_ROWS_PER_ORIGIN, KEEP_ACKNOWLEDGED_MS } from "../../extension/src/worker/drift-log.js";

const A = "https://a.example.com", B = "https://b.example.com";
let chrome, send;
const flush = () => new Promise((r) => setTimeout(r, 150));
const observe = (value, extra = {}, sender = siteSender(A)) => send({ type: "tt:obs", origin: A,
  obs: { method: "GET", url: `${A}/api/u`, status: 200, contentType: "application/json", ts: Date.now(), ...(value === undefined ? {} : { shape: buildShape(value) }), ...extra } }, sender);
const panel = () => send({ type: "tt:panelData", tabId: 1 });
const openTypes = async () => (await panel()).drifts.filter((d) => !d.acknowledged).map((d) => d.type);

beforeAll(async () => {
  vi.stubGlobal("navigator", { storage: { persist: async () => true, persisted: async () => true, estimate: async () => ({ usage: 1, quota: 100 }) } });
  chrome = makeChrome({ tabs: [{ id: 1, url: `${A}/p` }, { id: 2, url: `${B}/p` }], grantAll: true, storage: { notifyFloor: "off", ttAutoBackup: false } });
  vi.stubGlobal("chrome", chrome);
  await import("../../extension/src/background.js");
  send = chrome.dispatchMessage;
  for (const origin of [A, B]) await send({ type: "tt:setEnabled", origin, enabled: true });
});

describe("sender privileges", () => {
  it.each([["no identity", {}], ["another extension", { ...pageSender(), id: "evil" }],
    ["a site with no tab", { id: "telltale", origin: A, url: A }], ["an opaque frame", { id: "telltale", origin: "null", url: "about:blank", tab: { id: 1 } }]])(
    "should refuse %s", async (_n, sender) => expect(await send({ type: "tt:listOrigins" }, sender)).toEqual({ error: "forbidden" }));

  it.each(["tt:forget", "tt:schema", "tt:listOrigins", "tt:setRedaction", "tt:exportSnapshot", "constructor"])(
    "a content script should not be able to call %s", async (type) => expect(await send({ type, origin: A }, siteSender(A))).toEqual({ error: "unknown" }));

  it("should attribute observations to the sending site, whatever the message claims", async () => {
    await observe({ planted: true }, { url: `${B}/x` }, siteSender(B, 2));
    await flush();
    expect(await db.allByIndex("signatures", "origin", A)).toEqual([]);
    expect(await db.allByIndex("signatures", "origin", B)).toHaveLength(1);
  });

  it("should only tell a site its own policy, with a salt only in shapes mode", async () => {
    const { policy } = await send({ type: "tt:getPolicy", origin: B }, siteSender(A));
    expect(policy).toMatchObject({ enabled: true, redaction: "shapes" });
    expect(policy.salt).toBeTruthy();
    await send({ type: "tt:setFingerprints", enabled: false });
    expect((await send({ type: "tt:getPolicy" }, siteSender(A))).policy.salt).toBeUndefined();
    await send({ type: "tt:setFingerprints", enabled: true });
  });

  it("should survive malformed observations", async () => {
    for (const obs of [null, "x", {}, { method: 1, url: 2 }]) await send({ type: "tt:obs", obs }, siteSender(A));
    await flush();
    expect((await panel()).endpoints).toEqual([]);
  });
});

describe("transport anomalies end to end", () => {
  it("should notice a JSON endpoint turning into a web page", async () => {
    for (let i = 0; i < 12; i++) await observe({ id: i });
    await observe(undefined, { nonJson: true, contentType: "text/html" });
    await flush();
    expect(await openTypes()).toEqual(["content_type_changed"]);
  });

  it("should count failures even when error bodies are not JSON", async () => {
    await send({ type: "tt:acknowledge", origin: A });
    for (let i = 0; i < 30; i++) await observe({ id: i });
    for (let i = 0; i < 12; i++) await observe(undefined, { nonJson: true, contentType: "text/html", status: 502 });
    await flush();
    expect((await openTypes()).sort()).toEqual(["error_rate", "status_changed"]);
  });

  it("should not create endpoints for ordinary non-JSON traffic", async () => {
    await observe(undefined, { nonJson: true, contentType: "image/png", url: `${A}/logo.png` });
    await flush();
    expect((await panel()).endpoints).toHaveLength(1);
  });

  it("should keep one row for a slowdown however the measurement moves", async () => {
    await send({ type: "tt:acknowledge", origin: A });
    for (let i = 0; i < 40; i++) await observe({ id: i }, { ms: 50 });
    for (let i = 0; i < 9; i++) { await observe({ id: i }, { ms: 900 + i * 40 }); if (i % 3 === 2) await flush(); }
    const rows = (await panel()).drifts.filter((d) => d.type === "latency_spike");
    expect(rows).toHaveLength(1);
    expect(rows[0].count).toBeGreaterThan(1);
  });

  it("should lose nothing when batches overlap", async () => {
    const before = (await panel()).stats.samples;
    for (let round = 0; round < 4; round++) {
      await Promise.all(Array.from({ length: 10 }, (_, i) => observe({ id: i })));
      await new Promise((r) => setTimeout(r, 62));
    }
    await flush();
    expect((await panel()).stats.samples).toBe(before + 40);
  });
});

describe("retention", () => {
  const now = 1e12;
  const row = (id, over = {}) => ({ id, ts: now - id, acknowledged: false, ...over });
  it("should drop acknowledged rows after the retention period, never open ones", () => {
    const old = now - KEEP_ACKNOWLEDGED_MS - 1;
    expect(expiredRows([row(1, { ts: old, acknowledged: true }), row(2, { ts: old })], now).map((r) => r.id)).toEqual([1]);
  });
  it("should cap rows per site, giving up acknowledged and oldest rows first", () => {
    const rows = Array.from({ length: MAX_ROWS_PER_ORIGIN + 2 }, (_, i) => row(i + 1));
    rows[0].acknowledged = true;
    expect(expiredRows(rows, now).map((r) => r.id)).toEqual([1, MAX_ROWS_PER_ORIGIN + 2]);
  });
});

describe("forgetting a site", () => {
  it("should leave nothing behind, backups included", async () => {
    await send({ type: "tt:markNoise", origin: A, signatureId: (await panel()).endpoints[0].id, eventKey: "x|$" });
    await send({ type: "tt:makeBackup" });
    await send({ type: "tt:forget", origin: A });
    const left = {};
    for (const s of ["signatures", "drifts", "baselines", "origins", "suppressions", "meta", "specs"]) left[s] = await db.all(s);
    expect(JSON.stringify([left, chrome.storage.local._dump().ttBackup])).not.toContain("a.example.com");
    expect(left.origins).toHaveLength(1);        // the other site is untouched
  });
});
