// Telltale — MAIN-world interceptor (Tier 1). SOURCE TEMPLATE.
//
// Runs at document_start BEFORE app bundles capture fetch/XHR/WebSocket.
// Clones responses (never consumes the app's stream), extracts a structural
// SHAPE in-page (so only a tiny descriptor crosses the bridge), and posts it
// to the ISOLATED content script over a nonce-validated channel.
// Fail-open: any error falls through to the original call; never breaks the app.
//
// A MAIN-world classic script cannot `import`, so the shared shape/gRPC logic is
// INLINED from lib/ at build time by scripts/gen-interceptor.mjs — that is why
// this is a template and extension/src/interceptor.js is generated. Never hand-
// maintain two copies of the shape logic: a drift detector whose own core can
// silently diverge is the one bug we can't afford.
(() => {
  "use strict";
  if (window.__telltaleInstalled) return;
  window.__telltaleInstalled = true;

  const MARK = "__telltale_obs__";

  let nonce = null;
  const buffer = [];

  // Content script hands us a per-load nonce; until then we buffer.
  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (d && d.__telltale_init === true && typeof d.nonce === "string") {
      nonce = d.nonce;
      for (const obs of buffer.splice(0)) post(obs);
    }
  });

  function post(obs) {
    if (!nonce) { buffer.push(obs); return; }
    try { window.postMessage({ [MARK]: true, nonce, obs }, window.location.origin); }
    catch { /* swallow */ }
  }

  /* @telltale:inline lib/shape.js */

  /* @telltale:inline lib/grpc.js */

  // Local alias so the generated code reads like the original interceptor.
  const shape = (v, depth) => buildShape(v, depth || 0);

  // ---- observation builders --------------------------------------------------
  function baseObs(method, url, status, ct) {
    return {
      method: (method || "GET").toUpperCase(), url, status: status || 0,
      contentType: ct || "", ts: Date.now(),
    };
  }

  // Attach the REQUEST body's shape (B4). Drift on what we SEND is a real
  // signal: a client that starts omitting a field, or sends a string where the
  // server expects a number, breaks in exactly the same way.
  function withRequestShape(obs, reqBody) {
    const parsed = parseJsonBody(reqBody);
    if (parsed) obs.reqShape = shape(parsed, 0);
    return obs;
  }

  function buildObs(method, url, status, ct, body, gql, reqBody) {
    const obs = baseObs(method, url, status, ct);
    if (gql) obs.gql = gql;
    if (jsonish(ct) && body) {
      try { obs.shape = shape(JSON.parse(body), 0); } catch { obs.parseError = true; }
    } else obs.nonJson = true;
    return withRequestShape(obs, reqBody);
  }

  // gRPC-web: length-prefixed frames wrapping protobuf (or JSON). We can't know
  // field names without descriptors, but field numbers + wire types catch the
  // same breakage classes. See lib/grpc.js.
  function buildGrpcObs(method, url, status, ct, bytes, reqBody) {
    const obs = baseObs(method, url, status, ct);
    obs.grpc = { path: grpcPathOf(url) };
    const r = grpcShape(bytes, ct);
    if (r.json) obs.shape = shape(r.json, 0);
    else if (r.shape) obs.shape = r.shape;
    else if (r.parseError) obs.parseError = true;
    else obs.nonJson = true;
    if (r.frames) obs.grpc.frames = r.frames;
    return withRequestShape(obs, reqBody);
  }

  // ---- patch fetch ----
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      let reqBody = null, method = "GET", url = "";
      try {
        const [input, init] = args;
        url = typeof input === "string" ? input : (input && input.url) || "";
        method = (init && init.method) || (input && input.method) || "GET";
        // Only a string body is readable without consuming a Request stream.
        reqBody = init && typeof init.body === "string" ? init.body : null;
      } catch { /* ignore */ }
      const p = origFetch.apply(this, args);
      p.then((res) => {
        try {
          // Opaque (no-cors) / status-0 responses are unreadable from the page —
          // surface them as uncaptured so the panel can nudge Deep Capture (F1).
          if (res && (res.type === "opaque" || res.type === "opaqueredirect" || res.status === 0)) {
            post({ method: (method || "GET").toUpperCase(), url: res.url || url,
              status: res.status || 0, contentType: "", ts: Date.now(), uncaptured: res.type || "opaque" });
            return;
          }
          const clone = res.clone(); // never consume the app's stream
          const ct = clone.headers.get("content-type") || "";
          const finalUrl = res.url || url;
          if (isGrpcWeb(ct)) {
            if (isGrpcWebText(ct)) {
              clone.text().then((text) => {
                const bytes = b64ToBytes(text);
                if (bytes) post(buildGrpcObs(method, finalUrl, res.status, ct, bytes, reqBody));
              }).catch(() => {});
            } else {
              clone.arrayBuffer().then((buf) => {
                post(buildGrpcObs(method, finalUrl, res.status, ct, new Uint8Array(buf), reqBody));
              }).catch(() => {});
            }
            return;
          }
          clone.text().then((body) => {
            const gql = parseGqlInfo(reqBody);
            post(buildObs(method, finalUrl, res.status, ct, body, gql, reqBody));
          }).catch(() => {});
        } catch { /* fail-open */ }
      }).catch(() => {});
      return p;
    };
  }

  // ---- patch XHR ----
  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const open = XHR.prototype.open, send = XHR.prototype.send;
    XHR.prototype.open = function (m, u, ...rest) {
      this.__tt = { method: m, url: u }; return open.call(this, m, u, ...rest);
    };
    XHR.prototype.send = function (body) {
      try {
        this.addEventListener("load", () => {
          try {
            const ct = this.getResponseHeader("content-type") || "";
            const reqBody = typeof body === "string" ? body : null;
            const url = this.responseURL || this.__tt?.url;
            if (isGrpcWeb(ct)) {
              let bytes = null;
              if (isGrpcWebText(ct) && typeof this.responseText === "string") bytes = b64ToBytes(this.responseText);
              else if (this.response instanceof ArrayBuffer) bytes = new Uint8Array(this.response);
              if (bytes) post(buildGrpcObs(this.__tt?.method, url, this.status, ct, bytes, reqBody));
              return;
            }
            let text = "";
            if (this.responseType === "" || this.responseType === "text") text = this.responseText || "";
            else if (this.responseType === "json") text = JSON.stringify(this.response);
            const gql = parseGqlInfo(reqBody);
            post(buildObs(this.__tt?.method, url, this.status, ct, text, gql, reqBody));
          } catch { /* fail-open */ }
        });
      } catch { /* fail-open */ }
      return send.call(this, body);
    };
  }

  // ---- patch WebSocket ----
  // Sockets are the loudest thing on the page, so this path is capped hard: past
  // WS_SATURATE frames for a given (path, direction, message type) we post 1 in
  // WS_SAMPLE. The worker still drift-checks everything it receives; this cap is
  // about not flooding the message bridge.
  const WS_SATURATE = 300;
  const WS_SAMPLE = 10;
  const wsCounts = new Map();

  function wsShouldPost(key) {
    const n = (wsCounts.get(key) || 0) + 1;
    wsCounts.set(key, n);
    if (n <= WS_SATURATE) return true;
    return n % WS_SAMPLE === 0;
  }

  function wsPathOf(url) {
    try { return new URL(url, location.href).pathname; } catch { return String(url || "/"); }
  }

  function wsFrame(url, dir, data, state) {
    try {
      if (typeof data !== "string") {
        // Binary frames need a decoder we don't have — report once per socket so
        // the gap is visible in the panel instead of silently missing.
        if (!state.binaryReported) {
          state.binaryReported = true;
          post({ method: "WS", url, status: 0, contentType: "", ts: Date.now(), uncaptured: "ws-binary" });
        }
        return;
      }
      const trimmed = data.trim();
      if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return;   // heartbeats / protocol chatter
      let value;
      try { value = JSON.parse(trimmed); } catch { return; }
      const path = wsPathOf(url);
      const msgType = wsMessageType(value);
      if (!wsShouldPost(`${path}|${dir}|${msgType || "*"}`)) return;
      post({
        method: "WS", url, status: 200, contentType: "application/json", ts: Date.now(),
        ws: { path, dir, msgType }, shape: shape(value, 0),
      });
    } catch { /* fail-open */ }
  }

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    const instrument = (ws, url) => {
      const state = { binaryReported: false };
      ws.addEventListener("message", (ev) => wsFrame(url, "in", ev.data, state));
      const origSend = ws.send;
      // Patch the INSTANCE, not the prototype: no global mutation, and an app
      // that replaces WebSocket.prototype.send later still works.
      ws.send = function (data) {
        try { wsFrame(url, "out", data, state); } catch { /* fail-open */ }
        return origSend.call(this, data);
      };
    };
    const WSProxy = function (url, protocols) {
      const ws = protocols === undefined ? new OrigWS(url) : new OrigWS(url, protocols);
      try { instrument(ws, typeof url === "string" ? url : String(url)); } catch { /* fail-open */ }
      return ws;
    };
    WSProxy.prototype = OrigWS.prototype;
    for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
      try { WSProxy[k] = OrigWS[k]; } catch { /* readonly */ }
    }
    try { window.WebSocket = WSProxy; } catch { /* fail-open */ }
  }
})();
