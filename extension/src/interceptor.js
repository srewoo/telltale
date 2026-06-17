// Telltale — MAIN-world interceptor (Tier 1).
// Runs at document_start BEFORE app bundles capture fetch/XHR.
// Clones responses (never consumes the app's stream), extracts a structural
// SHAPE in-page (so only a tiny descriptor crosses the bridge), and posts it
// to the ISOLATED content script over a nonce-validated channel.
// Fail-open: any error falls through to the original call; never breaks the app.
(() => {
  "use strict";
  if (window.__telltaleInstalled) return;
  window.__telltaleInstalled = true;

  const MARK = "__telltale_obs__";
  const MAX_DEPTH = 12;
  const MAX_KEYS = 200;
  const MAX_ARR = 200;
  const MAX_STR = 64;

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

  const isISO = (s) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s);
  const reEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  const reUrl = /^https?:\/\//;
  const reUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Reduce a parsed JSON value to a structural shape node (single sample).
  function shape(v, depth) {
    if (depth > MAX_DEPTH) return { type: "object", capped: true };
    if (v === null) return { type: "null" };
    const t = typeof v;
    if (t === "string") {
      const node = { type: "string" };
      if (reEmail.test(v)) node.fmt = "email";
      else if (reUrl.test(v)) node.fmt = "url";
      else if (reUuid.test(v)) node.fmt = "uuid";
      else if (isISO(v)) node.fmt = "date";
      // small scalar sample for enum detection (content script redacts if needed)
      if (v.length <= MAX_STR) node.v = v;
      return node;
    }
    if (t === "number") return { type: "number", int: Number.isInteger(v), v };
    if (t === "boolean") return { type: "boolean", v };
    if (Array.isArray(v)) {
      const node = { type: "array", len: v.length };
      let el = null;
      for (let i = 0; i < Math.min(v.length, MAX_ARR); i++) {
        el = el ? unify(el, shape(v[i], depth + 1)) : shape(v[i], depth + 1);
      }
      if (el) node.element = el;
      return node;
    }
    if (t === "object") {
      const node = { type: "object", children: {} };
      let n = 0;
      for (const k of Object.keys(v)) {
        if (++n > MAX_KEYS) { node.capped = true; break; }
        node.children[k] = shape(v[k], depth + 1);
      }
      return node;
    }
    return { type: "unknown" };
  }

  // Unify two single-sample nodes (used for array elements).
  function unify(a, b) {
    if (!a) return b; if (!b) return a;
    if (a.type !== b.type) return { type: "union", of: [a.type, b.type] };
    if (a.type === "object") {
      const children = { ...(a.children || {}) };
      for (const k of Object.keys(b.children || {})) {
        children[k] = a.children?.[k] ? unify(a.children[k], b.children[k]) : b.children[k];
      }
      return { type: "object", children };
    }
    if (a.type === "array") return { type: "array", element: unify(a.element, b.element) };
    return a;
  }

  const jsonish = (ct) => !!ct && /[+/]json\b/i.test(ct);

  // Extract GraphQL operation info from a request body, if present.
  function gqlInfo(reqBody) {
    try {
      if (typeof reqBody !== "string") return null;
      const j = JSON.parse(reqBody);
      const op = Array.isArray(j) ? j[0] : j;
      if (!op || (!op.query && !op.operationName && !op.extensions)) return null;
      let name = op.operationName || null, kind = null;
      if (op.query) {
        const m = /\b(query|mutation|subscription)\s+([A-Za-z0-9_]+)?/.exec(op.query);
        if (m) { kind = m[1]; name = name || m[2] || null; }
      }
      const hash = op.extensions?.persistedQuery?.sha256Hash || null;
      return { name, kind, hash };
    } catch { return null; }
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
          clone.text().then((body) => {
            const gql = gqlInfo(reqBody);
            const obs = buildObs(method, res.url || url, res.status, ct, body, gql);
            post(obs);
          }).catch(() => {});
        } catch { /* fail-open */ }
      }).catch(() => {});
      return p;
    };
  }

  function buildObs(method, url, status, ct, body, gql) {
    const obs = {
      method: (method || "GET").toUpperCase(), url, status: status || 0,
      contentType: ct || "", ts: Date.now(),
    };
    if (gql) obs.gql = gql;
    if (jsonish(ct) && body) {
      try { obs.shape = shape(JSON.parse(body), 0); } catch { obs.parseError = true; }
    } else obs.nonJson = true;
    return obs;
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
            let text = "";
            if (this.responseType === "" || this.responseType === "text") text = this.responseText || "";
            else if (this.responseType === "json") text = JSON.stringify(this.response);
            const gql = gqlInfo(typeof body === "string" ? body : null);
            post(buildObs(this.__tt?.method, this.responseURL || this.__tt?.url, this.status, ct, text, gql));
          } catch { /* fail-open */ }
        });
      } catch { /* fail-open */ }
      return send.call(this, body);
    };
  }
})();
