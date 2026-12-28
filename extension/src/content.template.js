// Telltale — content script (ISOLATED world). SOURCE TEMPLATE.
// Receives observations from the MAIN-world interceptor over a private channel,
// applies the per-origin enable + redaction policy EARLY, and relays what
// survives to the background service worker.
(() => {
  "use strict";
  const origin = location.origin;
  const MAX_WAITING = 200;

  /* @telltale:inline lib/shape.js */

  let policy = null;          // unknown until the worker answers
  let channel = null;
  const waiting = [];

  function relay(obs) {
    if (!policy.enabled) return;                      // per-origin opt-in
    if (policy.redaction !== "values") {
      // Both directions: a request body is at least as sensitive as a response.
      if (obs.shape) redactShape(obs.shape, { salt: policy.salt });
      if (obs.reqShape) redactShape(obs.reqShape, { salt: policy.salt });
    }
    try { chrome.runtime.sendMessage({ type: "tt:obs", origin, obs })?.catch?.(() => {}); }
    catch { /* extension reloaded: this script is orphaned */ }
  }

  function receive(e) {
    let obs;
    try { obs = JSON.parse(e.detail); } catch { return; }
    if (!obs || typeof obs !== "object") return;
    if (policy) relay(obs);
    else if (waiting.length < MAX_WAITING) waiting.push(obs);
  }

  // First offer wins: it is made before any page script can run, so a later one
  // can only come from the page.
  document.addEventListener("telltale:channel", (e) => {
    if (channel || typeof e.detail !== "string" || !e.detail.startsWith("tt-")) return;
    channel = e.detail;
    document.addEventListener(channel, receive);
    document.dispatchEvent(new CustomEvent("telltale:accepted"));
  });
  document.dispatchEvent(new CustomEvent("telltale:hello"));

  function setPolicy(next) {
    policy = next;
    for (const obs of waiting.splice(0)) relay(obs);
  }

  chrome.runtime.sendMessage({ type: "tt:getPolicy", origin }, (res) => {
    if (chrome.runtime.lastError) return;
    setPolicy(res?.policy || { enabled: false, redaction: "shapes" });
  });

  // React to live policy changes (enable/disable, redaction toggle).
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "tt:policy" && msg.origin === origin) setPolicy(msg.policy);
  });
})();
