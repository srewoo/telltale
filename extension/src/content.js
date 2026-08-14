// Telltale — content script (ISOLATED world).
// Issues the per-load nonce to the MAIN-world interceptor, validates inbound
// observations, applies the per-origin enable + redaction policy EARLY, and
// relays surviving observations to the background service worker.
(() => {
  "use strict";
  const MARK = "__telltale_obs__";
  const origin = location.origin;
  const nonce = (crypto.randomUUID && crypto.randomUUID()) ||
    String(Date.now()) + Math.random().toString(36).slice(2);

  let policy = { enabled: false, redaction: "shapes" }; // safe default: off

  // Pull policy for this origin, then hand the interceptor its nonce.
  chrome.runtime.sendMessage({ type: "tt:getPolicy", origin }, (res) => {
    if (chrome.runtime.lastError) return;
    if (res && res.policy) policy = res.policy;
    window.postMessage({ __telltale_init: true, nonce }, origin);
  });

  // React to live policy changes (enable/disable, redaction toggle).
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "tt:policy" && msg.origin === origin) policy = msg.policy;
  });

  // Recursively strip/hash raw values when redaction is on (shapes-only).
  function redact(node) {
    if (!node || typeof node !== "object") return node;
    if ("v" in node) delete node.v;            // drop scalar samples
    if (node.children) for (const k in node.children) redact(node.children[k]);
    if (node.element) redact(node.element);
    return node;
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;                  // same-window only
    const d = e.data;
    if (!d || d[MARK] !== true) return;
    if (d.nonce !== nonce) return;                    // reject spoofed/forged
    if (!policy.enabled) return;                      // per-origin opt-in
    const obs = d.obs;
    if (!obs) return;
    if (policy.redaction === "shapes") {
      // Both directions: a request body is at least as sensitive as a response.
      if (obs.shape) redact(obs.shape);
      if (obs.reqShape) redact(obs.reqShape);
    }
    try { chrome.runtime.sendMessage({ type: "tt:obs", origin, obs }); }
    catch { /* worker asleep / context invalidated */ }
  });
})();
