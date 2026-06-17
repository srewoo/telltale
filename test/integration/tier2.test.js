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
    redactionFor: () => "values",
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
      redactionFor: () => "shapes",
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
