// Tier-1 capture paths added in v1.1: shape PARITY with lib/shape.js (the
// guarantee that makes generating interceptor.js safe), request-body shapes,
// WebSocket frames, and gRPC-web bodies.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { buildShape } from "../../extension/src/lib/shape.js";

const MARK = "__telltale_obs__";
const MODULE = "../../extension/src/interceptor.js";

function fakeResponse(body, { contentType = "application/json", status = 200, url = "https://app.example.com/api", binary = null } = {}) {
  return {
    url, status,
    clone: () => ({
      headers: { get: () => contentType },
      text: () => Promise.resolve(body),
      arrayBuffer: () => Promise.resolve(binary ? binary.buffer.slice(binary.byteOffset, binary.byteOffset + binary.byteLength) : new ArrayBuffer(0)),
    }),
  };
}

// Collect every observation posted during a window.
function collector() {
  const seen = [];
  const onMsg = (e) => { if (e.data && e.data[MARK] === true) seen.push(e.data.obs); };
  window.addEventListener("message", onMsg);
  return { seen, stop: () => window.removeEventListener("message", onMsg) };
}
const settle = () => new Promise((r) => setTimeout(r, 5));

async function loadInterceptor({ fetchImpl, WebSocketImpl } = {}) {
  delete window.__telltaleInstalled;
  if (fetchImpl) window.fetch = fetchImpl;
  if (WebSocketImpl) window.WebSocket = WebSocketImpl;
  vi.resetModules();
  await import(MODULE);
  window.dispatchEvent(new MessageEvent("message", { data: { __telltale_init: true, nonce: "n" }, source: window }));
  await settle();
}

// ---------------------------------------------------------------------------
describe("shape parity with lib/shape.js", () => {
  // If these ever disagree, the worker and the page are inferring different
  // contracts from the same bytes — the failure mode the codegen exists to
  // prevent, verified here behaviourally rather than by text comparison.
  const corpus = [
    { id: 1, name: "Ada" },
    { nested: { deep: { deeper: [1, 2, 3] } } },
    { list: [{ a: 1 }, { a: 2, b: "x" }] },
    { mixed: [1, "two", true] },
    { nul: null, zero: 0, empty: "", falsy: false },
    { email: "a@b.co", url: "https://x.y", uuid: "3b241101-e2bb-4255-8caf-4136c566a962", when: "2024-03-01T10:00:00Z" },
    { longString: "x".repeat(200) },
    [1, 2, 3],
    [{ k: "v" }],
    {},
    [],
    { float: 1.5, int: 7 },
  ];

  it.each(corpus.map((v, i) => [i, v]))("case %i should match buildShape exactly", async (_i, value) => {
    await loadInterceptor({ fetchImpl: () => Promise.resolve(fakeResponse(JSON.stringify(value))) });
    const c = collector();
    await window.fetch("https://app.example.com/api");
    await settle();
    c.stop();
    expect(c.seen[0].shape).toEqual(buildShape(value, 0));
  });

  it("should match on a deeply nested payload past the depth cap", async () => {
    let value = { leaf: 1 };
    for (let i = 0; i < 20; i++) value = { down: value };
    await loadInterceptor({ fetchImpl: () => Promise.resolve(fakeResponse(JSON.stringify(value))) });
    const c = collector();
    await window.fetch("https://app.example.com/api");
    await settle();
    c.stop();
    expect(c.seen[0].shape).toEqual(buildShape(value, 0));
  });
});

// ---------------------------------------------------------------------------
describe("request-body shapes (B4)", () => {
  beforeEach(async () => {
    await loadInterceptor({ fetchImpl: () => Promise.resolve(fakeResponse(JSON.stringify({ ok: true }))) });
  });

  it("should capture the shape of a JSON request body", async () => {
    const c = collector();
    await window.fetch("https://app.example.com/api", { method: "POST", body: JSON.stringify({ name: "Ada", age: 36 }) });
    await settle(); c.stop();
    expect(c.seen[0].reqShape).toEqual(buildShape({ name: "Ada", age: 36 }, 0));
    expect(c.seen[0].method).toBe("POST");
  });

  it("should ignore non-JSON bodies instead of guessing", async () => {
    const c = collector();
    await window.fetch("https://app.example.com/api", { method: "POST", body: "name=Ada&age=36" });
    await settle(); c.stop();
    expect(c.seen[0].reqShape).toBeUndefined();
  });

  it("should ignore a body that is JSON but not an object or array", async () => {
    const c = collector();
    await window.fetch("https://app.example.com/api", { method: "POST", body: '"just a string"' });
    await settle(); c.stop();
    expect(c.seen[0].reqShape).toBeUndefined();
  });

  it("should attach no request shape to a plain GET", async () => {
    const c = collector();
    await window.fetch("https://app.example.com/api");
    await settle(); c.stop();
    expect(c.seen[0].reqShape).toBeUndefined();
  });

  it("should still parse GraphQL operations alongside the request shape", async () => {
    const c = collector();
    await window.fetch("https://app.example.com/graphql", {
      method: "POST", body: JSON.stringify({ operationName: "GetUser", query: "query GetUser { me { id } }" }),
    });
    await settle(); c.stop();
    expect(c.seen[0].gql).toMatchObject({ name: "GetUser", kind: "query" });
    expect(c.seen[0].reqShape.children.query.type).toBe("string");
  });
});

// ---------------------------------------------------------------------------
describe("WebSocket capture (B5)", () => {
  // A minimal socket stub that lets a test push inbound frames and observe
  // whether the app's own send() still reaches the wire.
  function makeFakeWS() {
    const sent = [];
    class FakeWS {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      constructor(url, protocols) { this.url = url; this.protocols = protocols; this.listeners = {}; FakeWS.last = this; }
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
      send(data) { sent.push(data); }
      _emit(data) { for (const fn of this.listeners.message || []) fn({ data }); }
    }
    return { FakeWS, sent };
  }

  it("should capture an inbound JSON frame keyed by message type", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/socket");
    ws._emit(JSON.stringify({ type: "price_update", symbol: "ACME", price: 12.5 }));
    await settle(); c.stop();
    expect(c.seen).toHaveLength(1);
    expect(c.seen[0].ws).toMatchObject({ path: "/socket", dir: "in", msgType: "type:price_update" });
    expect(c.seen[0].shape.children.price.type).toBe("number");
  });

  it("should capture an outbound frame AND still deliver it to the socket", async () => {
    const { FakeWS, sent } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/socket");
    ws.send(JSON.stringify({ op: "subscribe", channel: "trades" }));
    await settle(); c.stop();
    expect(sent).toEqual([JSON.stringify({ op: "subscribe", channel: "trades" })]);   // fail-open: app unaffected
    expect(c.seen[0].ws).toMatchObject({ dir: "out", msgType: "op:subscribe" });
  });

  it("should separate message types into distinct observations", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/feed");
    ws._emit(JSON.stringify({ event: "tick", v: 1 }));
    ws._emit(JSON.stringify({ event: "trade", v: 2 }));
    await settle(); c.stop();
    expect(c.seen.map((o) => o.ws.msgType)).toEqual(["event:tick", "event:trade"]);
  });

  it("should ignore heartbeats and non-JSON protocol chatter", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/socket");
    ws._emit("ping");
    ws._emit("");
    ws._emit("not json {");
    await settle(); c.stop();
    expect(c.seen).toHaveLength(0);
  });

  it("should report a binary frame once per socket rather than dropping it silently", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/socket");
    ws._emit(new ArrayBuffer(8));
    ws._emit(new ArrayBuffer(8));
    ws._emit(new ArrayBuffer(8));
    await settle(); c.stop();
    expect(c.seen).toHaveLength(1);
    expect(c.seen[0].uncaptured).toBe("ws-binary");
  });

  it("should cap a chatty socket instead of flooding the bridge", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const c = collector();
    const ws = new window.WebSocket("wss://app.example.com/socket");
    for (let i = 0; i < 500; i++) ws._emit(JSON.stringify({ type: "tick", i }));
    await settle(); c.stop();
    // 300 uncapped + 1-in-10 of the remaining 200.
    expect(c.seen.length).toBe(320);
  });

  it("should preserve the WebSocket interface the app expects", async () => {
    const { FakeWS } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const ws = new window.WebSocket("wss://app.example.com/s", "proto");
    expect(window.WebSocket.OPEN).toBe(1);
    expect(ws instanceof window.WebSocket).toBe(true);
    expect(ws.protocols).toBe("proto");
  });

  it("should not break the app when a frame handler throws", async () => {
    const { FakeWS, sent } = makeFakeWS();
    await loadInterceptor({ WebSocketImpl: FakeWS });
    const ws = new window.WebSocket("wss://app.example.com/s");
    // A getter that throws on access is the nastiest thing a payload can be.
    const hostile = { get length() { throw new Error("boom"); } };
    expect(() => ws.send(hostile)).not.toThrow();
    expect(sent).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
describe("gRPC-web capture (B5)", () => {
  const varint = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; };
  const tag = (f, w) => varint((f << 3) | w);
  const pVarint = (f, n) => [...tag(f, 0), ...varint(n)];
  const pString = (f, s) => { const b = [...new TextEncoder().encode(s)]; return [...tag(f, 2), ...varint(b.length), ...b]; };
  const frame = (p) => { const n = p.length; return [0, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...p]; };

  it("should decode a protobuf body into field-number shapes", async () => {
    const bytes = new Uint8Array(frame([...pVarint(1, 42), ...pString(2, "Ada")]));
    await loadInterceptor({ fetchImpl: () => Promise.resolve(
      fakeResponse("", { contentType: "application/grpc-web+proto", binary: bytes, url: "https://app.example.com/pkg.Users/Get" })) });
    const c = collector();
    await window.fetch("https://app.example.com/pkg.Users/Get", { method: "POST" });
    await settle(); c.stop();
    expect(c.seen[0].grpc).toMatchObject({ path: "/pkg.Users/Get", frames: 1 });
    expect(c.seen[0].shape.children["1"]).toMatchObject({ type: "number", int: true });
    expect(c.seen[0].shape.children["2"]).toMatchObject({ type: "string" });
  });

  it("should decode a grpc-web-text (base64) body", async () => {
    const payload = frame([...pVarint(3, 9)]);
    const b64 = Buffer.from(Uint8Array.from(payload)).toString("base64");
    await loadInterceptor({ fetchImpl: () => Promise.resolve(
      fakeResponse(b64, { contentType: "application/grpc-web-text", url: "https://app.example.com/s.S/M" })) });
    const c = collector();
    await window.fetch("https://app.example.com/s.S/M", { method: "POST" });
    await settle(); c.stop();
    expect(c.seen[0].shape.children["3"]).toMatchObject({ type: "number", int: true });
  });

  it("should decode grpc-web+json frames as JSON", async () => {
    const body = [...new TextEncoder().encode(JSON.stringify({ id: 1, name: "Ada" }))];
    const bytes = new Uint8Array(frame(body));
    await loadInterceptor({ fetchImpl: () => Promise.resolve(
      fakeResponse("", { contentType: "application/grpc-web+json", binary: bytes, url: "https://app.example.com/s.S/M" })) });
    const c = collector();
    await window.fetch("https://app.example.com/s.S/M", { method: "POST" });
    await settle(); c.stop();
    expect(c.seen[0].shape).toEqual(buildShape({ id: 1, name: "Ada" }, 0));
  });

  it("should mark an undecodable gRPC body as a parse error, not invent a shape", async () => {
    const bytes = new Uint8Array([0, 0, 0, 0, 99]);   // frame claims 99 bytes, has none
    await loadInterceptor({ fetchImpl: () => Promise.resolve(
      fakeResponse("", { contentType: "application/grpc-web+proto", binary: bytes, url: "https://app.example.com/s.S/M" })) });
    const c = collector();
    await window.fetch("https://app.example.com/s.S/M", { method: "POST" });
    await settle(); c.stop();
    expect(c.seen[0].parseError).toBe(true);
    expect(c.seen[0].shape).toBeUndefined();
  });
});
