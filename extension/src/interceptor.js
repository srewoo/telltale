// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  GENERATED FILE — DO NOT EDIT.                                           ║
// ║  Source: extension/src/interceptor.template.js + the lib/ modules it     ║
// ║  inlines. Regenerate with: npm run gen                                   ║
// ╚══════════════════════════════════════════════════════════════════════════╝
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

  // ---- inlined from src/lib/shape.js (generated) ----
  // Telltale — structural shape extraction, shared by Tier-2 (background) and
  // mirrored by the Tier-1 interceptor (which can't import as a MAIN-world
  // classic script). Keep buildShape() in sync with src/interceptor.js.
  const MAX_DEPTH = 12, MAX_KEYS = 200, MAX_ARR = 200, MAX_STR = 64;

  const reEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  const reUrl = /^https?:\/\//;
  const reUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isISO = (s) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s);

  const jsonish = (ct) => !!ct && /[+/]json\b/i.test(ct);

  function buildShape(v, depth = 0) {
    if (depth > MAX_DEPTH) return { type: "object", capped: true };
    if (v === null) return { type: "null" };
    const t = typeof v;
    if (t === "string") {
      const node = { type: "string" };
      if (reEmail.test(v)) node.fmt = "email";
      else if (reUrl.test(v)) node.fmt = "url";
      else if (reUuid.test(v)) node.fmt = "uuid";
      else if (isISO(v)) node.fmt = "date";
      if (v.length <= MAX_STR) node.v = v;
      return node;
    }
    if (t === "number") return { type: "number", int: Number.isInteger(v), v };
    if (t === "boolean") return { type: "boolean", v };
    if (Array.isArray(v)) {
      const node = { type: "array", len: v.length };
      let el = null;
      for (let i = 0; i < Math.min(v.length, MAX_ARR); i++) {
        el = el ? unify(el, buildShape(v[i], depth + 1)) : buildShape(v[i], depth + 1);
      }
      if (el) node.element = el;
      return node;
    }
    if (t === "object") {
      const node = { type: "object", children: {} };
      let n = 0;
      for (const k of Object.keys(v)) {
        if (++n > MAX_KEYS) { node.capped = true; break; }
        node.children[k] = buildShape(v[k], depth + 1);
      }
      return node;
    }
    return { type: "unknown" };
  }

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

  // Strip raw scalar samples for shapes-only redaction.
  function redactShape(node) {
    if (!node || typeof node !== "object") return node;
    if ("v" in node) delete node.v;
    if (node.children) for (const k in node.children) redactShape(node.children[k]);
    if (node.element) redactShape(node.element);
    return node;
  }

  // ---- Heuristic PII detection (B6 / §9) -------------------------------------
  // Field-name heuristics for credential / PII-shaped fields.
  const PII_NAME = /(pass(word|wd)?|secret|token|api[_-]?key|apikey|auth(orization)?|bearer|ssn|social|credit|card|cvv|cvc|iban|routing|phone|mobile|tel|email|e[_-]?mail|address|dob|birth|passport|licen[sc]e|\btax\b|otp|pin)/i;
  const reEmailV = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  const reJWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;       // JWT
  const reCard = /^\d[\d ]{11,21}\d$/;                                        // 13–19 digit PAN
  const rePhone = /^\+?[\d][\d\s().-]{6,}$/;                                  // loose phone

  // True when a leaf node's sampled value looks like PII regardless of its name.
  function piiValue(node, name) {
    if (!("v" in node) || typeof node.v !== "string") return false;
    const v = node.v;
    if (reEmailV.test(v) || reJWT.test(v) || reCard.test(v)) return true;
    if (name && /(phone|mobile|tel)/i.test(name) && rePhone.test(v)) return true;
    return false;
  }

  // Strip sampled values from PII-shaped fields even when value capture is on.
  // Detection is by field name, detected format (email), or value pattern.
  // `name` is the field's key in its parent object.
  function redactPII(node, name) {
    if (!node || typeof node !== "object") return node;
    const byName = !!name && PII_NAME.test(name);
    const byFmt = node.fmt === "email";
    if ((byName || byFmt || piiValue(node, name)) && "v" in node) delete node.v;
    if (node.children) for (const k in node.children) redactPII(node.children[k], k);
    if (node.element) redactPII(node.element, name);
    return node;
  }

  // ---- WebSocket message typing (B5) -----------------------------------------
  // A single socket usually multiplexes many message kinds behind one URL — the
  // same one-URL-many-shapes problem GraphQL has. Nearly every protocol tags the
  // kind in a well-known top-level field, so we key on that; without it every
  // frame collapses into one useless union.
  const WS_TYPE_KEYS = ["type", "event", "op", "action", "kind", "method", "topic", "channel"];
  const MAX_TYPE_LEN = 64;

  function wsMessageType(v) {
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    for (const k of WS_TYPE_KEYS) {
      const val = v[k];
      if (typeof val === "string" && val.length > 0 && val.length <= MAX_TYPE_LEN) return `${k}:${val}`;
      if (typeof val === "number" && Number.isFinite(val)) return `${k}:${val}`;
    }
    return null;
  }

  // Parse a request body into a JSON value, or null when it isn't JSON. Used for
  // request-shape inference (B4) — content-type headers are unreliable across
  // fetch's many input forms, so we go by whether it actually parses.
  function parseJsonBody(body) {
    if (typeof body !== "string") return null;
    const s = body.trim();
    if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" ? v : null;
    } catch { return null; }
  }

  // Parse GraphQL operation info from a request body.
  function parseGqlInfo(reqBody) {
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
  // ---- end src/lib/shape.js ----

  // ---- inlined from src/lib/grpc.js (generated) ----
  // Telltale — gRPC-web framing + structural protobuf shapes (B5).
  //
  // We can't decode protobuf field NAMES without the .proto descriptors, but we
  // don't need them: drift detection only cares about structure. The wire format
  // gives us field numbers and wire types, which is enough to catch "field 4
  // vanished" or "field 2 went from varint to string" — the same breakage classes
  // we catch on JSON. Field numbers become the child keys, so every downstream
  // consumer (inference, drift, export) works unchanged.
  //
  // Framing (gRPC-web): repeated [1-byte flag][4-byte big-endian length][payload].
  // flag 0x00 = data frame, 0x80 = trailer frame (headers, not a message).

  const MAX_PROTO_DEPTH = 8;
  const MAX_FIELDS = 200;
  const MAX_BYTES = 512 * 1024;

  const isGrpcWeb = (ct) => !!ct && /application\/grpc(-web)?/i.test(ct);
  const isGrpcWebText = (ct) => !!ct && /grpc-web-text/i.test(ct);
  const isGrpcWebJson = (ct) => !!ct && /grpc-web\+json/i.test(ct);

  // gRPC method paths are already stable and never contain ids.
  function grpcPathOf(url) {
    try { return new URL(url).pathname; } catch { return String(url || "/"); }
  }

  // ---- frame parsing ---------------------------------------------------------
  /**
   * @param {Uint8Array} bytes
   * @returns {Array<{flag:number, payload:Uint8Array}>|null} null when malformed
   */
  function parseFrames(bytes) {
    if (!bytes || !bytes.length) return [];
    const frames = [];
    let pos = 0;
    while (pos + 5 <= bytes.length) {
      const flag = bytes[pos];
      const len = (bytes[pos + 1] << 24 | bytes[pos + 2] << 16 | bytes[pos + 3] << 8 | bytes[pos + 4]) >>> 0;
      pos += 5;
      if (len > MAX_BYTES || pos + len > bytes.length) return null;   // truncated / not gRPC-web
      frames.push({ flag, payload: bytes.subarray(pos, pos + len) });
      pos += len;
      if (frames.length > 64) break;
    }
    if (pos !== bytes.length && frames.length === 0) return null;
    return frames;
  }

  // ---- protobuf wire format -> shape node ------------------------------------
  function readVarint(buf, pos) {
    let result = 0, shift = 0, bytesRead = 0;
    while (pos + bytesRead < buf.length) {
      const b = buf[pos + bytesRead++];
      result += (b & 0x7f) * Math.pow(2, shift);
      shift += 7;
      if (!(b & 0x80)) return [result, pos + bytesRead];
      if (bytesRead > 10) return null;                                 // varint too long
    }
    return null;                                                       // truncated
  }

  // A byte run we're willing to call a string: valid UTF-8, no control bytes.
  // Control bytes are what distinguish an embedded message (whose tag bytes are
  // low) from human-readable text, so this check is also the message/string
  // discriminator — and it's content-independent enough to stay stable across
  // samples, which matters because a flip-flopping type would be false drift.
  function looksLikeText(buf) {
    if (!buf.length) return true;
    for (let i = 0; i < buf.length; i++) if (buf[i] < 0x20 && buf[i] !== 0x09) return false;
    try {
      const s = new TextDecoder("utf-8", { fatal: true }).decode(buf);
      return typeof s === "string";
    } catch { return false; }
  }

  function unifyRepeated(existing, next) {
    if (!existing) return next;
    if (existing.type === "array") {
      // Keep the first element shape; a heterogeneous repeated field surfaces as
      // a union at the element level.
      if (existing.element && existing.element.type !== next.type) {
        existing.element = { type: "union", of: [existing.element.type, next.type] };
      }
      return existing;
    }
    return { type: "array", len: 2, element: existing.type === next.type ? existing : { type: "union", of: [existing.type, next.type] } };
  }

  /**
   * Structural shape of a protobuf message. Returns null when the bytes are not
   * a well-formed message (so callers can fall back to bytes/parseError).
   * @param {Uint8Array} buf
   */
  function protoShape(buf, depth = 0) {
    if (depth > MAX_PROTO_DEPTH) return { type: "object", capped: true };
    if (!buf) return null;
    const children = {};
    let pos = 0, fields = 0;
    while (pos < buf.length) {
      const tag = readVarint(buf, pos);
      if (!tag) return null;
      const [tagVal, afterTag] = tag;
      const fieldNo = Math.floor(tagVal / 8);
      const wire = tagVal % 8;
      if (fieldNo < 1 || fieldNo > 536870911) return null;
      pos = afterTag;
      let node = null;
      if (wire === 0) {
        const v = readVarint(buf, pos);
        if (!v) return null;
        node = { type: "number", int: true };
        pos = v[1];
      } else if (wire === 5) {
        if (pos + 4 > buf.length) return null;
        node = { type: "number", int: false, bits: 32 };
        pos += 4;
      } else if (wire === 1) {
        if (pos + 8 > buf.length) return null;
        node = { type: "number", int: false, bits: 64 };
        pos += 8;
      } else if (wire === 2) {
        const l = readVarint(buf, pos);
        if (!l) return null;
        const [len, afterLen] = l;
        if (afterLen + len > buf.length) return null;
        const sub = buf.subarray(afterLen, afterLen + len);
        if (looksLikeText(sub)) {
          node = { type: "string" };
        } else {
          const nested = protoShape(sub, depth + 1);
          node = nested && Object.keys(nested.children || {}).length
            ? nested
            : { type: "string", fmt: "bytes" };
        }
        pos = afterLen + len;
      } else {
        return null;                                    // groups (3/4) / reserved
      }
      const key = String(fieldNo);
      children[key] = unifyRepeated(children[key], node);
      if (++fields > MAX_FIELDS) { break; }
    }
    if (!fields) return null;
    return { type: "object", children };
  }

  /**
   * Turn a raw gRPC-web response body into a shape node.
   * @param {Uint8Array} bytes decoded body (base64 already undone for -text)
   * @param {string} contentType
   * @returns {{shape?:object, frames:number, parseError?:boolean}}
   */
  function grpcShape(bytes, contentType) {
    const frames = parseFrames(bytes);
    if (frames === null) return { frames: 0, parseError: true };
    const data = frames.filter((f) => (f.flag & 0x80) === 0 && f.payload.length);
    if (!data.length) return { frames: frames.length };
    const first = data[0].payload;
    if (isGrpcWebJson(contentType)) {
      try {
        const text = new TextDecoder().decode(first);
        return { json: JSON.parse(text), frames: data.length };
      } catch { return { frames: data.length, parseError: true }; }
    }
    const shape = protoShape(first);
    if (!shape) return { frames: data.length, parseError: true };
    return { shape, frames: data.length };
  }

  // Decode a base64 body (grpc-web-text) into bytes. Returns null on bad input.
  function b64ToBytes(b64) {
    try {
      const bin = atob(String(b64).replace(/\s+/g, ""));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch { return null; }
  }
  // ---- end src/lib/grpc.js ----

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
