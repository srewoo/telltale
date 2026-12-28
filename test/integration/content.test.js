// The content script is the policy gate between a website and the extension.
import { describe, it, expect, vi, afterEach } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { interceptorListener } from "../helpers/channel.js";
import { buildShape } from "../../extension/src/lib/shape.js";

// Scripts from earlier tests stay attached to the document, so each load gets
// its own channel.
let loads = 0;

async function loadContent(policy, { offer = true } = {}) {
  let answer;
  const CHANNEL = `tt-test-${++loads}`;
  const chrome = makeChrome();
  chrome.runtime.sendMessage = vi.fn((msg, cb) => {
    if (msg.type === "tt:getPolicy") answer = () => cb({ policy });
    return Promise.resolve();
  });
  vi.stubGlobal("chrome", chrome);
  vi.resetModules();
  // Play the interceptor: offer a channel when greeted.
  const greet = () => { if (offer) document.dispatchEvent(new CustomEvent("telltale:channel", { detail: CHANNEL })); };
  document.addEventListener("telltale:hello", greet, { once: true });
  await import("../../extension/src/content.js");
  const relayed = () => chrome.runtime.sendMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === "tt:obs").map((m) => m.obs);
  const emit = (obs, name = CHANNEL) => document.dispatchEvent(new CustomEvent(name, { detail: typeof obs === "string" ? obs : JSON.stringify(obs) }));
  return { chrome, relayed, emit, answer: () => answer() };
}
const body = (v) => ({ method: "GET", url: "https://x/a", shape: buildShape(v) });

afterEach(() => vi.unstubAllGlobals());

describe("content script relay", () => {
  it("should relay an observation, keeping samples in values mode", async () => {
    const c = await loadContent({ enabled: true, redaction: "values" });
    c.answer();
    c.emit(body({ a: 1 }));
    expect(c.relayed()[0].shape.children.a.v).toBe(1);
  });

  it("should strip values from both directions in shapes-only mode", async () => {
    const c = await loadContent({ enabled: true, redaction: "shapes" });
    c.answer();
    c.emit({ ...body({ secret: "value", list: ["a", "b"] }), reqShape: buildShape({ password: "hunter2" }) });
    expect(JSON.stringify(c.relayed())).not.toMatch(/value|hunter2|"a"|"b"/);
  });

  it("should fingerprint enum-like values only when the policy carries a salt", async () => {
    const c = await loadContent({ enabled: true, redaction: "shapes", salt: "s" });
    c.answer();
    c.emit(body({ status: "active", password: "hunter2" }));
    const { status, password } = c.relayed()[0].shape.children;
    expect(status.hs).toHaveLength(1);
    expect(status.v).toBeUndefined();
    expect(password.hs).toBeUndefined();
  });

  it("should drop everything when the origin is not enabled", async () => {
    const c = await loadContent({ enabled: false, redaction: "shapes" });
    c.answer();
    c.emit(body({ a: 1 }));
    expect(c.relayed()).toEqual([]);
  });

  it("should hold observations until the policy is known, then apply it", async () => {
    const c = await loadContent({ enabled: true, redaction: "shapes" });
    c.emit(body({ a: 1 }));
    expect(c.relayed()).toEqual([]);
    c.answer();
    expect(c.relayed()).toHaveLength(1);
  });

  it("should react to a live policy change for this origin only", async () => {
    const c = await loadContent({ enabled: false, redaction: "shapes" });
    c.answer();
    const policy = { enabled: true, redaction: "values" };
    await c.chrome.runtime.onMessage._emit({ type: "tt:policy", origin: "https://elsewhere.test", policy });
    c.emit(body({ a: 1 }));
    expect(c.relayed()).toEqual([]);
    await c.chrome.runtime.onMessage._emit({ type: "tt:policy", origin: location.origin, policy });
    c.emit(body({ a: 1 }));
    expect(c.relayed()).toHaveLength(1);
  });
});

describe("the page cannot use the channel", () => {
  it("should ignore a channel offered after the interceptor's", async () => {
    const c = await loadContent({ enabled: true, redaction: "values" });
    c.answer();
    document.dispatchEvent(new CustomEvent("telltale:channel", { detail: "tt-forged" }));
    c.emit(body({ forged: true }), "tt-forged");
    expect(c.relayed()).toEqual([]);
  });

  it("should ignore window messages and malformed payloads", async () => {
    const c = await loadContent({ enabled: true, redaction: "values" });
    c.answer();
    window.dispatchEvent(new MessageEvent("message", { data: { __telltale_obs__: true, obs: body({ a: 1 }) }, source: window }));
    for (const junk of ["{not json", "null", "3"]) c.emit(junk);
    expect(c.relayed()).toEqual([]);
  });

  it("the interceptor should stop revealing its channel once accepted", async () => {
    delete window.__telltaleInstalled;
    vi.resetModules();
    await import("../../extension/src/interceptor.js");
    const first = interceptorListener(), second = interceptorListener();
    expect(first.channel).toMatch(/^tt-/);
    expect(second.channel).toBeNull();
    first.stop(); second.stop();
  });
});
