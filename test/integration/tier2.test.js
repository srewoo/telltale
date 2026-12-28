// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import * as tier2 from "../../extension/src/lib/tier2.js";

let chrome, observations;

// Configure sendCommand to answer Network.getResponseBody with a chosen body.
function withBody(body, base64Encoded = false) {
  chrome.debugger.sendCommand = vi.fn((target, method, params, cb) => {
    if (method === "Network.getResponseBody") return cb({ body, base64Encoded });
    return cb({});
  });
}

async function fireRequest(tabId, { url, mimeType = "application/json", status = 200, postData = null, requestId = "r1" }) {
  const ev = chrome.debugger.onEvent;
  await ev._emit({ tabId }, "Network.requestWillBeSent", { requestId, request: { method: "GET", url, postData } });
  await ev._emit({ tabId }, "Network.responseReceived", { requestId, response: { mimeType, status, url } });
  await ev._emit({ tabId }, "Network.loadingFinished", { requestId });
}

beforeEach(() => {
  chrome = makeChrome();
  vi.stubGlobal("chrome", chrome);
  observations = [];
  tier2.setupTier2({
    onObservation: (origin, obs) => { observations.push({ origin, obs }); },
    policyFor: () => ({ redaction: "values" }),
  });
});

describe("setupTier2", () => {
  it("should register CDP event + detach listeners", () => {
    expect(chrome.debugger.onEvent.addListener).toHaveBeenCalled();
    expect(chrome.debugger.onDetach.addListener).toHaveBeenCalled();
  });
});

describe("attach / detach", () => {
  it("should attach the debugger and enable the Network domain", async () => {
    const ok = await tier2.attach(7, "https://app.example.com");
    expect(ok).toBe(true);
    expect(tier2.isAttached(7)).toBe(true);
    expect(chrome.debugger.attach).toHaveBeenCalledWith({ tabId: 7 }, "1.3", expect.any(Function));
  });

  it("should be idempotent on a second attach", async () => {
    await tier2.attach(7, "https://app.example.com");
    chrome.debugger.attach.mockClear();
    expect(await tier2.attach(7, "https://app.example.com")).toBe(true);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("should soft-fail when the debugger cannot attach (e.g. DevTools open)", async () => {
    chrome.debugger.attach = vi.fn((t, v, cb) => { chrome.runtime.lastError = { message: "Another debugger" }; cb(); chrome.runtime.lastError = null; });
    const ok = await tier2.attach(8, "https://x.com");
    expect(ok).toBe(false);
    expect(tier2.isAttached(8)).toBe(false);
  });

  it("should detach cleanly", async () => {
    await tier2.attach(9, "https://x.com");
    await tier2.detach(9);
    expect(tier2.isAttached(9)).toBe(false);
    expect(chrome.debugger.detach).toHaveBeenCalled();
  });

  it("should drop attachment when Chrome emits onDetach", async () => {
    await tier2.attach(10, "https://x.com");
    await chrome.debugger.onDetach._emit({ tabId: 10 }, "target_closed");
    expect(tier2.isAttached(10)).toBe(false);
  });
});

describe("network capture → observation", () => {
  it("should build a shape from a JSON response body", async () => {
    await tier2.attach(1, "https://app.example.com");
    withBody(JSON.stringify({ id: 1, name: "x" }));
    await fireRequest(1, { url: "https://app.example.com/api/u" });

    expect(observations).toHaveLength(1);
    const { origin, obs } = observations[0];
    expect(origin).toBe("https://app.example.com");
    expect(obs.tier).toBe("cdp");
    expect(obs.shape.children.id.type).toBe("number");
  });

  it("should ignore responses from a different origin than the bound one", async () => {
    await tier2.attach(1, "https://app.example.com");
    withBody(JSON.stringify({ a: 1 }));
    await fireRequest(1, { url: "https://OTHER.com/api" });
    expect(observations).toHaveLength(0);
  });

  it("should emit metadata-only for non-JSON responses", async () => {
    await tier2.attach(1, "https://app.example.com");
    await fireRequest(1, { url: "https://app.example.com/page", mimeType: "text/html" });
    expect(observations).toHaveLength(1);
    expect(observations[0].obs.nonJson).toBe(true);
    expect(observations[0].obs.shape).toBeUndefined();
  });

  it("should decode base64-encoded bodies", async () => {
    await tier2.attach(1, "https://app.example.com");
    withBody(btoa(JSON.stringify({ ok: true })), true);
    await fireRequest(1, { url: "https://app.example.com/b64" });
    expect(observations[0].obs.shape.children.ok.type).toBe("boolean");
  });

  it("should flag a parse error for malformed JSON", async () => {
    await tier2.attach(1, "https://app.example.com");
    withBody("{not json");
    await fireRequest(1, { url: "https://app.example.com/bad" });
    expect(observations[0].obs.parseError).toBe(true);
  });

  it("should attach GraphQL operation info from the request body", async () => {
    await tier2.attach(1, "https://app.example.com");
    withBody(JSON.stringify({ data: {} }));
    await fireRequest(1, {
      url: "https://app.example.com/graphql",
      postData: JSON.stringify({ query: "query GetThing { thing { id } }" }),
    });
    expect(observations[0].obs.gql).toMatchObject({ name: "GetThing", kind: "query" });
  });

  it("should redact sampled values when the origin is shapes-only", async () => {
    tier2.setupTier2({
      onObservation: (origin, obs) => observations.push({ origin, obs }),
      policyFor: () => ({ redaction: "shapes" }),
    });
    await tier2.attach(1, "https://app.example.com");
    withBody(JSON.stringify({ name: "secret" }));
    await fireRequest(1, { url: "https://app.example.com/u" });
    expect(observations.at(-1).obs.shape.children.name.v).toBeUndefined();
  });

  it("should ignore events for tabs that are not attached", async () => {
    await chrome.debugger.onEvent._emit({ tabId: 99 }, "Network.loadingFinished", { requestId: "z" });
    expect(observations).toHaveLength(0);
  });
});

describe("SSE capture", () => {
  it("should build a synthetic observation from an SSE message", async () => {
    await tier2.attach(2, "https://app.example.com");
    await chrome.debugger.onEvent._emit({ tabId: 2 }, "Network.eventSourceMessageReceived",
      { requestId: "sse1", data: JSON.stringify({ tick: 1 }) });
    const sse = observations.find((o) => o.obs.sse);
    expect(sse).toBeDefined();
    expect(sse.obs.shape.children.tick.type).toBe("number");
  });

  it("should ignore empty or non-JSON SSE data", async () => {
    await tier2.attach(2, "https://app.example.com");
    await chrome.debugger.onEvent._emit({ tabId: 2 }, "Network.eventSourceMessageReceived", { requestId: "s", data: "" });
    await chrome.debugger.onEvent._emit({ tabId: 2 }, "Network.eventSourceMessageReceived", { requestId: "s", data: "plain text" });
    expect(observations.filter((o) => o.obs.sse)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// v1.1 Tier-2 paths: WebSocket frames, gRPC-web bodies, request-body shapes,
// and the redaction guard that used to be wired to nothing.
// ---------------------------------------------------------------------------
const ORIGIN = "https://app.example.com";

describe("WebSocket frames over CDP", () => {
  async function socket(tabId, url = "wss://app.example.com/feed", requestId = "ws1") {
    await tier2.attach(tabId, ORIGIN);
    await chrome.debugger.onEvent._emit({ tabId }, "Network.webSocketCreated", { requestId, url });
    return requestId;
  }

  it("should capture an inbound frame keyed by message type", async () => {
    const id = await socket(20);
    await chrome.debugger.onEvent._emit({ tabId: 20 }, "Network.webSocketFrameReceived",
      { requestId: id, response: { payloadData: JSON.stringify({ type: "tick", px: 1.5 }) } });
    expect(observations).toHaveLength(1);
    expect(observations[0].obs.ws).toMatchObject({ path: "/feed", dir: "in", msgType: "type:tick" });
    expect(observations[0].obs.shape.children.px.type).toBe("number");
  });

  it("should capture an outbound frame", async () => {
    const id = await socket(21);
    await chrome.debugger.onEvent._emit({ tabId: 21 }, "Network.webSocketFrameSent",
      { requestId: id, response: { payloadData: JSON.stringify({ op: "sub" }) } });
    expect(observations[0].obs.ws).toMatchObject({ dir: "out", msgType: "op:sub" });
  });

  it("should ignore frames from an unknown socket and non-JSON payloads", async () => {
    await tier2.attach(22, ORIGIN);
    await chrome.debugger.onEvent._emit({ tabId: 22 }, "Network.webSocketFrameReceived",
      { requestId: "unknown", response: { payloadData: "{}" } });
    expect(observations).toHaveLength(0);

    const id = await socket(22, "wss://app.example.com/f2", "ws2");
    for (const payload of ["ping", "", "not json {", undefined]) {
      await chrome.debugger.onEvent._emit({ tabId: 22 }, "Network.webSocketFrameReceived",
        { requestId: id, response: { payloadData: payload } });
    }
    expect(observations).toHaveLength(0);
  });

  it("should forget a socket when it closes", async () => {
    const id = await socket(23);
    await chrome.debugger.onEvent._emit({ tabId: 23 }, "Network.webSocketClosed", { requestId: id });
    await chrome.debugger.onEvent._emit({ tabId: 23 }, "Network.webSocketFrameReceived",
      { requestId: id, response: { payloadData: "{}" } });
    expect(observations).toHaveLength(0);
  });
});

describe("gRPC-web over CDP", () => {
  const frame = (p) => { const n = p.length; return [0, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, ...p]; };
  const proto = [0x08, 0x2a, 0x12, 0x03, 0x41, 0x64, 0x61];   // field1 varint 42, field2 string "Ada"

  it("should decode a base64 protobuf body into field-number shapes", async () => {
    await tier2.attach(30, ORIGIN);
    withBody(Buffer.from(Uint8Array.from(frame(proto))).toString("base64"), true);
    await fireRequest(30, { url: `${ORIGIN}/pkg.Users/Get`, mimeType: "application/grpc-web+proto", requestId: "g1" });
    const obs = observations[0].obs;
    expect(obs.grpc).toMatchObject({ path: "/pkg.Users/Get", frames: 1 });
    expect(obs.shape.children["1"]).toMatchObject({ type: "number", int: true });
    expect(obs.shape.children["2"]).toMatchObject({ type: "string" });
  });

  it("should decode a grpc-web+json body", async () => {
    await tier2.attach(31, ORIGIN);
    const body = [...new TextEncoder().encode(JSON.stringify({ id: 1 }))];
    withBody(Buffer.from(Uint8Array.from(frame(body))).toString("base64"), true);
    await fireRequest(31, { url: `${ORIGIN}/s.S/M`, mimeType: "application/grpc-web+json", requestId: "g2" });
    expect(observations[0].obs.shape.children.id.type).toBe("number");
  });

  it("should flag an undecodable gRPC body rather than invent a shape", async () => {
    await tier2.attach(32, ORIGIN);
    withBody(Buffer.from(Uint8Array.from([0, 0, 0, 0, 99])).toString("base64"), true);
    await fireRequest(32, { url: `${ORIGIN}/s.S/M`, mimeType: "application/grpc-web+proto", requestId: "g3" });
    expect(observations[0].obs.parseError).toBe(true);
  });

  it("should skip a gRPC response whose body cannot be fetched", async () => {
    await tier2.attach(33, ORIGIN);
    chrome.debugger.sendCommand = vi.fn((t, m, p, cb) => {
      if (m === "Network.getResponseBody") { chrome.runtime.lastError = { message: "gone" }; cb(); chrome.runtime.lastError = null; return; }
      cb({});
    });
    await fireRequest(33, { url: `${ORIGIN}/s.S/M`, mimeType: "application/grpc-web+proto", requestId: "g4" });
    expect(observations).toHaveLength(0);
  });
});

describe("request-body shapes over CDP", () => {
  it("should infer a shape from postData", async () => {
    await tier2.attach(40, ORIGIN);
    withBody(JSON.stringify({ ok: true }));
    await fireRequest(40, { url: `${ORIGIN}/api/orders`, postData: JSON.stringify({ sku: "A1", qty: 2 }), requestId: "p1" });
    expect(observations[0].obs.reqShape.children.qty).toMatchObject({ type: "number", int: true });
  });

  it("should attach no request shape to a non-JSON body", async () => {
    await tier2.attach(41, ORIGIN);
    withBody(JSON.stringify({ ok: true }));
    await fireRequest(41, { url: `${ORIGIN}/api/orders`, postData: "a=1&b=2", requestId: "p2" });
    expect(observations[0].obs.reqShape).toBeUndefined();
  });
});

describe("redaction guard", () => {
  // This path was previously dead: setupTier2 was called without redactionFor,
  // so the guard never ran. These tests hold it wired.
  it("should strip values from both directions in shapes-only mode", async () => {
    tier2.setupTier2({
      onObservation: (origin, obs) => observations.push({ origin, obs }),
      policyFor: () => ({ redaction: "shapes" }),
    });
    await tier2.attach(50, ORIGIN);
    withBody(JSON.stringify({ name: "Ada", token: "secret" }));
    await fireRequest(50, { url: `${ORIGIN}/api/me`, postData: JSON.stringify({ password: "hunter2" }), requestId: "s1" });
    const obs = observations[0].obs;
    expect(obs.shape.children.name.v).toBeUndefined();
    expect(obs.shape.children.token.v).toBeUndefined();
    expect(obs.reqShape.children.password.v).toBeUndefined();
    expect(obs.shape.children.name.type).toBe("string");     // structure survives
  });

  it("should keep values in values mode", async () => {
    tier2.setupTier2({
      onObservation: (origin, obs) => observations.push({ origin, obs }),
      policyFor: () => ({ redaction: "values" }),
    });
    await tier2.attach(51, ORIGIN);
    withBody(JSON.stringify({ name: "Ada" }));
    await fireRequest(51, { url: `${ORIGIN}/api/me`, requestId: "s2" });
    expect(observations[0].obs.shape.children.name.v).toBe("Ada");
  });

  it("should await an async policy lookup", async () => {
    tier2.setupTier2({
      onObservation: (origin, obs) => observations.push({ origin, obs }),
      policyFor: async () => ({ redaction: "shapes" }),
    });
    await tier2.attach(52, ORIGIN);
    withBody(JSON.stringify({ name: "Ada" }));
    await fireRequest(52, { url: `${ORIGIN}/api/me`, requestId: "s3" });
    expect(observations[0].obs.shape.children.name.v).toBeUndefined();
  });

  it("should fail safe to shapes-only if the policy lookup throws", async () => {
    tier2.setupTier2({
      onObservation: (origin, obs) => observations.push({ origin, obs }),
      policyFor: () => { throw new Error("worker asleep"); },
    });
    await tier2.attach(53, ORIGIN);
    withBody(JSON.stringify({ name: "Ada" }));
    await fireRequest(53, { url: `${ORIGIN}/api/me`, requestId: "s4" });
    expect(observations[0].obs.shape.children.name.v).toBeUndefined();
  });
});

describe("what belongs to the watched page", () => {
  const request = async (source, { id = "q", url, type, documentURL, body = { a: 1 }, headers = {} }) => {
    withBody(JSON.stringify(body));
    const emit = (m, p) => chrome.debugger.onEvent._emit(source, m, p);
    await emit("Network.requestWillBeSent", { requestId: id, type, documentURL, timestamp: 10, request: { method: "GET", url } });
    await emit("Network.responseReceived", { requestId: id, timestamp: 10.25, response: { mimeType: "application/json", status: 200, url, headers } });
    await emit("Network.loadingFinished", { requestId: id });
  };
  const page = `${ORIGIN}/dashboard`;

  it("should capture an API on another host, with timing and headers", async () => {
    await tier2.attach(60, ORIGIN);
    await request({ tabId: 60 }, { url: "https://api.example.com/u", type: "Fetch", documentURL: page, headers: { "API-Version": "3", "Set-Cookie": "s=1" } });
    expect(observations[0]).toMatchObject({ origin: ORIGIN, obs: { url: "https://api.example.com/u", ms: 250, headers: { "api-version": "3" } } });
    expect(JSON.stringify(observations)).not.toContain("s=1");
  });
  it("should ignore other sites' frames and cross-origin non-API resources", async () => {
    await tier2.attach(61, ORIGIN);
    await request({ tabId: 61 }, { url: "https://ads.net/bid", type: "XHR", documentURL: "https://ads.net/frame" });
    await request({ tabId: 61 }, { url: "https://cdn.net/data.json", type: "Script", documentURL: page });
    expect(observations).toEqual([]);
  });
  it("should watch web workers but not foreign frames", async () => {
    await tier2.attach(62, ORIGIN);
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith({ tabId: 62 }, "Target.setAutoAttach", expect.objectContaining({ flatten: true }), expect.any(Function));
    const spy = chrome.debugger.sendCommand;
    await chrome.debugger.onEvent._emit({ tabId: 62 }, "Target.attachedToTarget", { sessionId: "w", targetInfo: { type: "worker" } });
    await chrome.debugger.onEvent._emit({ tabId: 62 }, "Target.attachedToTarget", { sessionId: "f", targetInfo: { type: "iframe" } });
    expect(spy.mock.calls.filter((c) => c[1] === "Network.enable" && c[0].sessionId).map((c) => c[0].sessionId)).toEqual(["w"]);
    await request({ tabId: 62, sessionId: "w" }, { url: "https://api.example.com/from-worker", type: "Fetch", documentURL: `${ORIGIN}/w.js` });
    expect(observations).toHaveLength(1);
  });
  it("should ask for a request body CDP left out of the event", async () => {
    await tier2.attach(65, ORIGIN);
    chrome.debugger.sendCommand = vi.fn((t, method, p, cb) => cb({ "Network.getResponseBody": { body: "{}" }, "Network.getRequestPostData": { postData: '{"qty":1}' } }[method] || {}));
    const emit = (m, p) => chrome.debugger.onEvent._emit({ tabId: 65 }, m, { requestId: "p", ...p });
    await emit("Network.requestWillBeSent", { request: { method: "POST", url: `${ORIGIN}/o`, hasPostData: true } });
    await emit("Network.responseReceived", { response: { mimeType: "application/json", status: 200 } });
    await emit("Network.loadingFinished", {});
    expect(observations[0].obs.reqShape.children.qty).toBeDefined();
  });
  it("should follow the tab when it navigates to another watched site", async () => {
    await tier2.attach(63, ORIGIN);
    await tier2.attach(63, "https://second.example.com");
    await request({ tabId: 63 }, { url: "https://second.example.com/x", type: "Fetch", documentURL: "https://second.example.com/" });
    expect(observations[0].origin).toBe("https://second.example.com");
  });
  it("should decode binary socket frames", async () => {
    await tier2.attach(64, ORIGIN);
    await chrome.debugger.onEvent._emit({ tabId: 64 }, "Network.webSocketCreated", { requestId: "b", url: "wss://rt.example.com/s" });
    const payloadData = Buffer.from([0x81, 0xa4, 0x74, 0x79, 0x70, 0x65, 0xa1, 0x78]).toString("base64");   // {type:"x"}
    await chrome.debugger.onEvent._emit({ tabId: 64 }, "Network.webSocketFrameReceived", { requestId: "b", response: { opcode: 2, payloadData } });
    expect(observations[0].obs.ws.msgType).toBe("type:x");
  });
});
