import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { buildShape } from "../../extension/src/lib/shape.js";

const MARK = "__telltale_obs__";
const MODULE = "../../extension/src/content.js";

// Capture the per-load nonce the content script hands the interceptor.
function captureNonce() {
  return new Promise((resolve) => {
    const onMsg = (e) => {
      if (e.data && e.data.__telltale_init === true) {
        window.removeEventListener("message", onMsg);
        resolve(e.data.nonce);
      }
    };
    window.addEventListener("message", onMsg);
  });
}

function postObs(nonce, obs) {
  window.dispatchEvent(new MessageEvent("message", { data: { [MARK]: true, nonce, obs }, source: window }));
}

async function loadContent(policy) {
  const chrome = makeChrome({ respond: (m) => (m.type === "tt:getPolicy" ? { policy } : { ok: true }) });
  vi.stubGlobal("chrome", chrome);
  vi.resetModules();
  const noncePromise = captureNonce();
  await import(MODULE);
  const nonce = await noncePromise;
  return { chrome, nonce };
}

describe("content script relay", () => {
  it("should relay a valid observation to the background", async () => {
    const { chrome, nonce } = await loadContent({ enabled: true, redaction: "values" });
    postObs(nonce, { method: "GET", url: "x", shape: buildShape({ a: 1 }, 0) });
    const sent = chrome.runtime.sendMessage.mock.calls.find((c) => c[0].type === "tt:obs");
    expect(sent).toBeDefined();
    expect(sent[0].obs.shape.children.a.v).toBe(1); // values mode keeps samples
  });

  it("should redact sampled values in shapes-only mode", async () => {
    const { chrome, nonce } = await loadContent({ enabled: true, redaction: "shapes" });
    postObs(nonce, { shape: buildShape({ secret: "value" }, 0) });
    const sent = chrome.runtime.sendMessage.mock.calls.find((c) => c[0].type === "tt:obs");
    expect(sent[0].obs.shape.children.secret.v).toBeUndefined();
  });

  it("should reject observations with a forged nonce", async () => {
    const { chrome } = await loadContent({ enabled: true, redaction: "values" });
    postObs("WRONG-NONCE", { shape: buildShape({ a: 1 }, 0) });
    expect(chrome.runtime.sendMessage.mock.calls.some((c) => c[0].type === "tt:obs")).toBe(false);
  });

  it("should drop observations when the origin is not enabled", async () => {
    const { chrome, nonce } = await loadContent({ enabled: false, redaction: "shapes" });
    postObs(nonce, { shape: buildShape({ a: 1 }, 0) });
    expect(chrome.runtime.sendMessage.mock.calls.some((c) => c[0].type === "tt:obs")).toBe(false);
  });

  it("should react to a live tt:policy enable message", async () => {
    const { chrome, nonce } = await loadContent({ enabled: false, redaction: "shapes" });
    // flip policy on via the runtime message listener the content script registered
    await chrome.runtime.onMessage._emit({ type: "tt:policy", origin: location.origin, policy: { enabled: true, redaction: "values" } });
    postObs(nonce, { shape: buildShape({ a: 1 }, 0) });
    expect(chrome.runtime.sendMessage.mock.calls.some((c) => c[0].type === "tt:obs")).toBe(true);
  });
});
