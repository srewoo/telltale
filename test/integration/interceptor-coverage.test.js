// Capture paths added in v1.2: Request bodies, timing, XHR, binary sockets, and
// gaps that must be reported rather than silent.
import { describe, it, expect, vi, afterEach } from "vitest";
import { interceptorListener } from "../helpers/channel.js";

const URL_ = "https://api.acme.com/u";
let c;
const reply = (body, ct = "application/json", over = {}) => ({ url: URL_, status: 200, headers: { get: (n) => (n === "content-type" ? ct : n === "sunset" ? "soon" : null) },
  clone: vi.fn(() => ({ text: async () => body })), ...over });
async function load(globals) {
  delete window.__telltaleInstalled;
  Object.assign(window, globals);
  vi.resetModules();
  await import("../../extension/src/interceptor.js");
  c = interceptorListener();
}
const next = (n = 1) => vi.waitFor(() => { expect(c.seen.length).toBeGreaterThanOrEqual(n); return c.seen; });
const settle = () => new Promise((r) => setTimeout(r, 15));
afterEach(() => { c?.stop(); vi.unstubAllGlobals(); });

describe("fetch", () => {
  it("should read the body of a Request object without consuming it", async () => {
    vi.stubGlobal("Request", globalThis.Request);
    let received;
    await load({ fetch: async (r) => { received = await r.text(); return reply('{"ok":true}'); } });
    await window.fetch(new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: '{"qty":2}' }));
    const [obs] = await next();
    expect(received).toBe('{"qty":2}');
    expect(obs.method).toBe("POST");
    expect(obs.reqShape.children.qty.type).toBe("number");
  });
  it("should record duration and contract headers only", async () => {
    await load({ fetch: async () => { await settle(); return reply("{}"); } });
    await window.fetch(URL_);
    const [obs] = await next();
    expect(obs.ms).toBeGreaterThanOrEqual(10);
    expect(obs.headers).toEqual({ "content-type": "application/json", sunset: "soon" });
  });
  it("should not read bodies it has no use for, and should report streams", async () => {
    const html = reply("<p>", "text/html"), sse = reply("", "text/event-stream");
    const queue = [html, sse];
    await load({ fetch: async () => queue.shift() });
    await window.fetch(URL_); await window.fetch(URL_);
    const seen = await next(2);
    expect(seen.map((o) => o.nonJson || o.uncaptured)).toEqual([true, "stream"]);
    expect(html.clone).not.toHaveBeenCalled();
    expect(sse.clone).not.toHaveBeenCalled();
  });
  it("should pass rejections through and never throw on odd arguments", async () => {
    const err = new TypeError("offline");
    await load({ fetch: () => Promise.reject(err) });
    await expect(window.fetch(URL_)).rejects.toBe(err);
    await expect(window.fetch({ toString() { throw new Error("odd"); } })).rejects.toBe(err);
  });
});

describe("XHR", () => {
  class FakeXHR extends EventTarget {
    readyState = 0; status = 200; responseType = ""; responseText = '{"id":1}'; responseURL = URL_;
    open() {} getResponseHeader(n) { return n === "content-type" ? "application/json" : null; }
    send() { this.readyState = 2; this.dispatchEvent(new Event("readystatechange")); this.dispatchEvent(new Event("load")); }
  }
  it("should capture text and json responses and the request body", async () => {
    await load({ XMLHttpRequest: FakeXHR });
    const a = new XMLHttpRequest(); a.open("POST", "/u"); a.send('{"q":1}');
    const b = new XMLHttpRequest(); b.responseType = "json"; b.response = { ok: true }; b.open("GET", "/u"); b.send();
    const seen = await next(2);
    expect(seen[0]).toMatchObject({ method: "POST", url: URL_ });
    expect(seen[0].reqShape.children.q).toBeDefined();
    expect(seen[1].shape.children.ok.type).toBe("boolean");
    expect(Object.keys(a)).not.toContain("__tt");
  });
});

describe("binary sockets and workers", () => {
  class FakeWS extends EventTarget { static OPEN = 1; sent = []; constructor(url) { super(); this.url = url; } send(d) { this.sent.push(d); } }
  const open = async () => { await load({ WebSocket: FakeWS }); return new window.WebSocket("wss://rt.acme.com/s"); };
  const deliver = (ws, bytes) => ws.dispatchEvent(new MessageEvent("message", { data: bytes }));

  it("should decode MessagePack in both directions and leave the app's data alone", async () => {
    const ws = await open();
    const bytes = Uint8Array.of(0x81, 0xa2, 0x6f, 0x70, 0xa1, 0x78);     // {op:"x"}
    ws.send(bytes); deliver(ws, bytes);
    const seen = await next(2);
    expect(seen.map((o) => o.ws)).toEqual([{ path: "/s", dir: "out", msgType: "op:x" }, { path: "/s", dir: "in", msgType: "op:x" }]);
    expect(ws.sent[0]).toBe(bytes);
  });
  it("should report an unknown encoding once", async () => {
    const ws = await open();
    for (let i = 0; i < 3; i++) deliver(ws, Uint8Array.of(0xc1, 0xff, 0xff));
    await settle();
    expect(c.seen.map((o) => o.uncaptured)).toEqual(["ws-binary"]);
  });
  it("should support subclassing WebSocket", async () => {
    await open();
    class Mine extends window.WebSocket { hello() { return "hi"; } }
    expect(new Mine("wss://rt.acme.com/s").hello()).toBe("hi");
  });
  it("should report a web worker as a gap and still create it", async () => {
    class FakeWorker { constructor(u) { this.u = u; } }
    await load({ Worker: FakeWorker });
    expect(new window.Worker("/w.js")).toBeInstanceOf(FakeWorker);
    expect((await next())[0]).toMatchObject({ uncaptured: "web-worker", url: "/w.js" });
  });
});
