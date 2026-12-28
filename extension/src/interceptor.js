// GENERATED FILE — DO NOT EDIT.
// Source: extension/src/interceptor.template.js + the lib/ modules it inlines.
// Regenerate with: npm run gen
// Telltale — MAIN-world interceptor (Tier 1). SOURCE TEMPLATE.
//
// Runs at document_start BEFORE app bundles capture fetch/XHR/WebSocket.
// Clones responses (never consumes the app's stream), extracts a structural
// SHAPE in-page (so only a tiny descriptor crosses the bridge), and hands it to
// the ISOLATED content script over a private channel.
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
  Object.defineProperty(window, "__telltaleInstalled", { value: true, configurable: true });

  // ---- private channel to the content script ----
  // Both scripts run at document_start, before any page script exists, and agree
  // on a random event name synchronously. Page code never sees the name, so it
  // can neither read observations nor forge them. The primitives are captured
  // now because the page may replace them later.
  const { CustomEvent, JSON: { stringify } } = window;
  const dispatch = EventTarget.prototype.dispatchEvent.bind(document);
  const listen = EventTarget.prototype.addEventListener.bind(document);
  const channel = `tt-${Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join("")}`;
  const offerChannel = () => dispatch(new CustomEvent("telltale:channel", { detail: channel }));
  // Whichever script loads second completes the handshake. Once the content
  // script has accepted, stop answering: later greetings come from the page.
  listen("telltale:hello", offerChannel);
  listen("telltale:accepted", () => document.removeEventListener("telltale:hello", offerChannel), { once: true });
  offerChannel();

  function post(obs) {
    // Strings cross the world boundary intact in every browser; objects do not.
    try { dispatch(new CustomEvent(channel, { detail: stringify(obs) })); }
    catch { /* never break the page */ }
  }

  // ---- inlined from src/lib/shape.js (generated) ----
  /* v8 ignore start */
  // Telltale — structural shape extraction. The single implementation: the worker
  // imports it, and scripts/gen-interceptor.mjs inlines it into the page-side
  // scripts, which cannot import.
  const MAX_DEPTH = 12, MAX_KEYS = 200, MAX_ARR = 200, MAX_STR = 64;
  // One more than the enum limit: enough to know "too many to be an enum".
  const MAX_VALUES = 13;
  // Children of an object used as a dictionary ({"u_81…": {...}, "u_82…": {...}})
  // collapse under this key, so a new id is not a "new field".
  const MAP_KEY = "{key}";

  const reEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
  const reUrl = /^https?:\/\//;
  const reUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const reIdKey = /^(\d+|[0-9a-f]{16,}|[0-9A-HJKMNP-TV-Z]{26})$/i;
  const isISO = (s) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s);
  const isIdKey = (k) => reIdKey.test(k) || reUuid.test(k);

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
        el = unify(el, buildShape(v[i], depth + 1));
      }
      if (el) node.element = el;
      return node;
    }
    if (t === "object") return objectShape(v, depth);
    return { type: "unknown" };
  }

  function objectShape(v, depth) {
    const node = { type: "object", children: {} };
    // `__proto__` is legal JSON but assigning it would swap the prototype.
    const keys = Object.keys(v).filter((k) => k !== "__proto__");
    if (keys.length && keys.every(isIdKey)) {
      let el = null;
      for (const k of keys.slice(0, MAX_KEYS)) el = unify(el, buildShape(v[k], depth + 1));
      node.children[MAP_KEY] = el;
      return node;
    }
    if (keys.length > MAX_KEYS) node.capped = true;
    for (const k of keys.slice(0, MAX_KEYS)) node.children[k] = buildShape(v[k], depth + 1);
    return node;
  }

  // Property names come from API responses, so "constructor" and "toString" are
  // ordinary field names. Never read them through the prototype chain.
  const ownChild = (children, k) => (children && Object.hasOwn(children, k) ? children[k] : undefined);

  const membersOf = (n) => (n.type === "union" ? n.of : [n.type]);

  /**
   * Combine the shapes of two items of one array. Differences between items are
   * recorded rather than flattened away, because each is ordinary in real APIs:
   *   nullable — some items hold null
   *   partial  — some items lack the field
   *   union    — items genuinely hold different types
   */
  function unify(a, b) {
    if (!a) return b; if (!b) return a;
    const flags = {};
    if (a.nullable || b.nullable) flags.nullable = true;
    if (a.partial || b.partial) flags.partial = true;
    if (a.type === "null" || b.type === "null") {
      if (a.type === b.type) return { type: "null", ...flags };
      return { ...(a.type === "null" ? b : a), ...flags, nullable: true };
    }
    if (a.type !== b.type || a.type === "union") {
      return { type: "union", of: [...new Set([...membersOf(a), ...membersOf(b)])], ...flags };
    }
    if (a.type === "object") {
      const children = {};
      for (const k of new Set([...Object.keys(a.children || {}), ...Object.keys(b.children || {})])) {
        const ca = ownChild(a.children, k), cb = ownChild(b.children, k);
        children[k] = ca && cb ? unify(ca, cb) : { ...(ca || cb), partial: true };
      }
      return { type: "object", children, ...flags };
    }
    if (a.type === "array") {
      const element = unify(a.element, b.element);
      return { type: "array", ...(element ? { element } : {}), ...flags };
    }
    return { ...unifyScalars(a, b), ...flags };
  }

  function unifyScalars(a, b) {
    const node = { type: a.type };
    if (a.type === "number") {
      node.int = !!a.int && !!b.int;
      const ra = rangeOf(a), rb = rangeOf(b);
      if (ra && rb) node.rng = [Math.min(ra[0], rb[0]), Math.max(ra[1], rb[1])];
    }
    if (a.fmt && a.fmt === b.fmt) node.fmt = a.fmt;
    const vs = [...new Set([...sampleValues(a), ...sampleValues(b)])];
    if (vs.length === 1 && "v" in a && "v" in b) node.v = vs[0];
    else if (vs.length) node.vs = vs.slice(0, MAX_VALUES);
    return node;
  }

  // Distinct scalar values sampled in a node: one, or several for array items.
  const sampleValues = (n) => (n.vs ? n.vs : "v" in n ? [n.v] : []);

  const rangeOf = (n) => n.rng || (typeof n.v === "number" ? [n.v, n.v] : null);

  /**
   * Order-of-magnitude summary of a numeric sample, e.g. 19.99 -> {hi:1}.
   * Coarse on purpose: it is what range-drift detection needs, and it is all that
   * survives in shapes-only mode.
   */
  function magnitudeOf(n) {
    if (n.mag) return n.mag;
    const r = rangeOf(n);
    if (!r) return null;
    const digits = (x) => (x === 0 || !Number.isFinite(x) ? 0 : Math.floor(Math.log10(Math.abs(x))));
    const hi = Math.max(digits(r[0]), digits(r[1]));
    return { hi, neg: r[0] < 0 };
  }

  // ---- redaction -------------------------------------------------------------
  const PII_NAME = /(pass(word|wd)?|secret|token|api[_-]?key|apikey|auth(orization)?|bearer|ssn|social|credit|card|cvv|cvc|iban|routing|phone|mobile|tel|email|e[_-]?mail|address|dob|birth|passport|licen[sc]e|\btax\b|otp|pin)/i;
  // Personal but token-shaped: fine to keep as a value the user opted into,
  // never fingerprinted in shapes-only mode.
  const PERSONAL_NAME = /(name|user|login|handle|city|street|company|employer|gender|nationality)/i;
  const reToken = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

  /**
   * Salted 32-bit fingerprint of a short token. Lets shapes-only mode notice a
   * never-seen enum value without storing the value.
   */
  function fingerprint(salt, value) {
    let h = 2166136261;
    for (const c of `${salt}|${value}`) h = Math.imul(h ^ c.codePointAt(0), 16777619);
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    return ((h ^ (h >>> 13)) >>> 0).toString(36);
  }

  function fingerprintsOf(node, name, salt) {
    if (!salt || node.type !== "string" || node.fmt) return null;
    if (name && (PII_NAME.test(name) || PERSONAL_NAME.test(name))) return null;
    const vs = sampleValues(node);
    if (!vs.length || !vs.every((v) => reToken.test(v))) return null;
    return vs.map((v) => fingerprint(salt, v));
  }

  /**
   * Strip every raw value (shapes-only mode). Numbers keep only their order of
   * magnitude. With a salt, enum-like strings keep a fingerprint.
   */
  function redactShape(node, opts = {}, name = null) {
    if (!node || typeof node !== "object") return node;
    const hs = fingerprintsOf(node, name, opts.salt);
    if (hs) node.hs = hs;
    if (node.type === "number") { const mag = magnitudeOf(node); if (mag) node.mag = mag; }
    delete node.v; delete node.vs; delete node.rng;
    if (node.children) for (const k of Object.keys(node.children)) redactShape(node.children[k], opts, k);
    if (node.element) redactShape(node.element, opts, name);
    return node;
  }

  // ---- Heuristic PII detection (B6 / §9) -------------------------------------
  const reJWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;       // JWT
  const reCard = /^\d[\d ]{11,21}\d$/;                                        // 13–19 digit PAN
  const rePhone = /^\+?[\d][\d\s().-]{6,}$/;                                  // loose phone

  // True when a sampled value looks like PII regardless of the field's name.
  function piiValue(v, name) {
    if (typeof v !== "string") return false;
    if (reEmail.test(v) || reJWT.test(v) || reCard.test(v)) return true;
    return !!name && /(phone|mobile|tel)/i.test(name) && rePhone.test(v);
  }

  // Strip sampled values from PII-shaped fields even when value capture is on.
  // Detection is by field name, detected format (email), or value pattern.
  // `name` is the field's key in its parent object.
  function redactPII(node, name) {
    if (!node || typeof node !== "object") return node;
    const pii = (!!name && PII_NAME.test(name)) || node.fmt === "email" ||
      sampleValues(node).some((v) => piiValue(v, name));
    if (pii) { delete node.v; delete node.vs; delete node.rng; }
    if (node.children) for (const k of Object.keys(node.children)) redactPII(node.children[k], k);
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

  // ---- response headers that carry contract meaning --------------------------
  // An allowlist, so cookies, tokens and tracing ids are never read.
  const CONTRACT_HEADERS = ["content-type", "api-version", "x-api-version", "deprecation", "sunset"];

  function pickHeaders(get) {
    const out = {};
    for (const h of CONTRACT_HEADERS) {
      let v = null;
      try { v = get(h); } catch { /* not exposed cross-origin */ }
      if (v) out[h] = h === "content-type" ? String(v).split(";")[0].trim().toLowerCase() : String(v).slice(0, MAX_STR);
    }
    return out;
  }
  /* v8 ignore stop */
  // ---- end src/lib/shape.js ----

  // ---- inlined from src/lib/grpc.js (generated) ----
  /* v8 ignore start */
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
      let node;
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
   * @returns {{shape?:object, json?:unknown, frames:number, parseError?:boolean}}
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
  /* v8 ignore stop */
  // ---- end src/lib/grpc.js ----

  // ---- inlined from src/lib/binary.js (generated) ----
  /* v8 ignore start */
  // Telltale — binary WebSocket frames. A socket's encoding is not announced, so
  // it is identified from the frames: JSON text in a binary frame, MessagePack,
  // or protobuf (structure only). Anything else is reported as a visible gap.

  const MAX_FRAME = 512 * 1024;
  // Almost any short byte string parses as protobuf by accident, so that guess
  // must survive several frames before it is believed.
  const PROTO_PROOF = 5;

  function bytesToJSON(bytes) {
    const first = bytes[0];
    if (first !== 0x7b && first !== 0x5b) return null;           // { or [
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return null; }
  }

  /** Decode one MessagePack value; throws unless it consumes the input exactly. */
  function decodeMsgpack(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const text = new TextDecoder("utf-8", { fatal: true });
    let pos = 0;
    const take = (n) => { const at = pos; pos += n; if (pos > bytes.length) throw new RangeError("truncated"); return at; };
    const str = (n) => { const at = take(n); return text.decode(bytes.subarray(at, at + n)); };
    const uint = (size) => {
      const at = take(size);
      return size === 1 ? view.getUint8(at) : size === 2 ? view.getUint16(at) : size === 4 ? view.getUint32(at) : Number(view.getBigUint64(at));
    };
    const int = (size) => {
      const at = take(size);
      return size === 1 ? view.getInt8(at) : size === 2 ? view.getInt16(at) : size === 4 ? view.getInt32(at) : Number(view.getBigInt64(at));
    };
    const list = (n, depth) => { const out = []; for (let i = 0; i < n; i++) out.push(value(depth + 1)); return out; };
    const map = (n, depth) => {
      const out = {};
      for (let i = 0; i < n; i++) {
        const k = value(depth + 1);
        if (typeof k !== "string" && typeof k !== "number") throw new TypeError("unusual key");
        if (k !== "__proto__") out[k] = value(depth + 1); else value(depth + 1);
      }
      return out;
    };
    const opaque = (n) => { take(n); return "\u0000".repeat(65); };   // binary: a string with no sampled value

    function value(depth) {
      if (depth > 32) throw new RangeError("too deep");
      const b = uint(1);
      if (b < 0x80) return b;
      if (b < 0x90) return map(b & 15, depth);
      if (b < 0xa0) return list(b & 15, depth);
      if (b < 0xc0) return str(b & 31);
      if (b >= 0xe0) return b - 256;
      switch (b) {
        case 0xc0: return null;
        case 0xc2: return false;
        case 0xc3: return true;
        case 0xc4: case 0xc5: case 0xc6: return opaque(uint(1 << (b - 0xc4)));
        case 0xc7: case 0xc8: case 0xc9: return opaque(uint(1 << (b - 0xc7)) + 1);
        case 0xca: return view.getFloat32(take(4));
        case 0xcb: return view.getFloat64(take(8));
        case 0xcc: case 0xcd: case 0xce: case 0xcf: return uint(1 << (b - 0xcc));
        case 0xd0: case 0xd1: case 0xd2: case 0xd3: return int(1 << (b - 0xd0));
        case 0xd4: case 0xd5: case 0xd6: case 0xd7: case 0xd8: return opaque((1 << (b - 0xd4)) + 1);
        case 0xd9: case 0xda: case 0xdb: return str(uint(1 << (b - 0xd9)));
        case 0xdc: case 0xdd: return list(uint(b === 0xdc ? 2 : 4), depth);
        case 0xde: case 0xdf: return map(uint(b === 0xde ? 2 : 4), depth);
        default: throw new TypeError("reserved byte");
      }
    }
    const out = value(0);
    if (pos !== bytes.length) throw new RangeError("trailing bytes");
    return out;
  }

  function msgpackValue(bytes) {
    try { const v = decodeMsgpack(bytes); return v && typeof v === "object" ? v : null; } catch { return null; }
  }

  /**
   * Per-socket, per-direction decoder. Each call returns the frames that became
   * usable: `{ value }` for decoded data, `{ shape }` for protobuf structure.
   * `failed` turns true once the encoding proves unrecognisable.
   * @param {(bytes: Uint8Array) => object|null} protoShapeOf
   */
  function binaryDecoder(protoShapeOf) {
    let codec = null, pending = [], failed = false;
    const fail = () => { failed = true; pending = []; return []; };

    function push(bytes) {
      if (failed || !bytes.length || bytes.length > MAX_FRAME) return [];
      if (codec !== "proto") {
        const json = codec === "msgpack" ? null : bytesToJSON(bytes);
        if (json) { codec = "json"; return [{ value: json }]; }
        const packed = codec === "json" ? null : msgpackValue(bytes);
        if (packed) { codec = "msgpack"; return [{ value: packed }]; }
        if (codec) return fail();
      }
      const shape = protoShapeOf(bytes);
      if (!shape) return fail();
      if (codec === "proto") return [{ shape }];
      pending.push({ shape });
      if (pending.length < PROTO_PROOF) return [];
      codec = "proto";
      return pending.splice(0);
    }
    return { push, get failed() { return failed; } };
  }
  /* v8 ignore stop */
  // ---- end src/lib/binary.js ----

  // Local alias so the generated code reads like the original interceptor.
  const shape = (v, depth) => buildShape(v, depth || 0);

  // ---- observation builders --------------------------------------------------
  const now = () => performance.now();

  /**
   * @param {{method?:string,url?:string,status?:number,ct?:string,started?:number,ended?:number,header?:(n:string)=>string|null}} r
   */
  function baseObs(r) {
    const obs = { method: String(r.method || "GET").toUpperCase(), url: r.url, status: r.status || 0,
      contentType: r.ct || "", ts: Date.now() };
    if (r.started != null) obs.ms = Math.round((r.ended ?? now()) - r.started);
    if (r.header) obs.headers = pickHeaders(r.header);
    return obs;
  }

  // Attach the REQUEST body's shape (B4). Drift on what we SEND is a real
  // signal: a client that starts omitting a field, or sends a string where the
  // server expects a number, breaks in exactly the same way.
  function withRequestShape(obs, reqBody) {
    const parsed = parseJsonBody(reqBody);
    if (parsed) obs.reqShape = shape(parsed, 0);
    return obs;
  }

  function textObs(r, body, reqBody) {
    const obs = baseObs(r);
    const gql = parseGqlInfo(reqBody);
    if (gql) obs.gql = gql;
    if (jsonish(r.ct) && body) {
      try { obs.shape = shape(JSON.parse(body), 0); } catch { obs.parseError = true; }
    } else obs.nonJson = true;
    return withRequestShape(obs, reqBody);
  }

  // gRPC-web: length-prefixed frames wrapping protobuf (or JSON). We can't know
  // field names without descriptors, but field numbers + wire types catch the
  // same breakage classes. See lib/grpc.js.
  function grpcObs(r, bytes, reqBody) {
    const obs = baseObs(r);
    obs.grpc = { path: grpcPathOf(r.url) };
    const g = grpcShape(bytes, r.ct);
    if (g.json) obs.shape = shape(g.json, 0);
    else if (g.shape) obs.shape = g.shape;
    else if (g.parseError) obs.parseError = true;
    else obs.nonJson = true;
    if (g.frames) obs.grpc.frames = g.frames;
    return withRequestShape(obs, reqBody);
  }

  const uncaptured = (method, url, why, status = 0) =>
    post({ method: String(method || "GET").toUpperCase(), url: String(url || ""), status, contentType: "", ts: Date.now(), uncaptured: why });

  // ---- patch fetch ----
  // Read what the call will send WITHOUT disturbing it. Must run before the real
  // fetch, which consumes a Request's body.
  function describeRequest([input, init]) {
    const isRequest = typeof Request === "function" && input instanceof Request;
    const method = init?.method || (isRequest ? input.method : "GET");
    const out = { method, url: isRequest ? input.url : String(input), body: null };
    if (typeof init?.body === "string") out.body = init.body;
    else if (init?.body == null && isRequest && input.body !== null && !input.bodyUsed &&
             !/^(GET|HEAD)$/i.test(method) && jsonish(input.headers.get("content-type"))) {
      out.body = input.clone().text().catch(() => null);
    }
    return out;
  }

  async function observeResponse(res, req, started) {
    // Opaque (no-cors) / status-0 responses are unreadable from the page —
    // surface them as uncaptured so the panel can nudge Deep Capture (F1).
    if (res.type === "opaque" || res.type === "opaqueredirect" || res.status === 0) {
      uncaptured(req.method, res.url || req.url, res.type || "opaque", res.status || 0);
      return;
    }
    const ended = now();              // time to headers, before we read the body
    const header = (n) => res.headers.get(n);
    const r = { method: req.method, url: res.url || req.url, status: res.status, ct: header("content-type") || "",
      started, ended, header };
    // A stream may never end; reading a clone of it would buffer forever.
    if (/^text\/event-stream/i.test(r.ct)) { uncaptured(req.method, r.url, "stream", r.status); return; }
    if (!isGrpcWeb(r.ct)) {
      // Bodies are read from a clone, never the app's own stream, and only when
      // they are JSON: nothing else about other responses is used.
      const text = jsonish(r.ct) ? await res.clone().text() : "";
      post(textObs(r, text, await req.body));
      return;
    }
    const clone = res.clone();
    const bytes = isGrpcWebText(r.ct) ? b64ToBytes(await clone.text()) : new Uint8Array(await clone.arrayBuffer());
    if (bytes) post(grpcObs(r, bytes, await req.body));
  }

  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      let req = null;
      try { req = describeRequest(args); } catch { /* fail-open */ }
      const started = now();
      const p = origFetch.apply(this, args);
      if (req) p.then((res) => observeResponse(res, req, started)).catch(() => { /* fail-open */ });
      return p;
    };
  }

  // ---- patch XHR ----
  const XHR = window.XMLHttpRequest;
  const xhrInfo = new WeakMap();      // private: nothing is written onto the app's object

  function observeXHR(xhr, info) {
    const header = (n) => xhr.getResponseHeader(n);
    const r = { method: info.method, url: xhr.responseURL || info.url, status: xhr.status,
      ct: header("content-type") || "", started: info.started, ended: info.headersAt ?? now(), header };
    const readable = xhr.responseType === "" || xhr.responseType === "text";
    if (isGrpcWeb(r.ct)) {
      let bytes = null;
      if (isGrpcWebText(r.ct) && readable) bytes = b64ToBytes(xhr.responseText);
      else if (xhr.response instanceof ArrayBuffer) bytes = new Uint8Array(xhr.response);
      if (bytes) post(grpcObs(r, bytes, info.body));
      return;
    }
    const text = readable ? xhr.responseText || "" : xhr.responseType === "json" ? stringify(xhr.response) : "";
    post(textObs(r, text, info.body));
  }

  if (XHR) {
    const open = XHR.prototype.open, send = XHR.prototype.send;
    XHR.prototype.open = function (method, url, ...rest) {
      xhrInfo.set(this, { method, url: String(url) });
      return open.call(this, method, url, ...rest);
    };
    XHR.prototype.send = function (body) {
      try {
        const info = { ...xhrInfo.get(this), body: typeof body === "string" ? body : null, started: now() };
        this.addEventListener("readystatechange", () => { if (this.readyState === 2) info.headersAt = now(); });
        this.addEventListener("load", () => { try { observeXHR(this, info); } catch { /* fail-open */ } }, { once: true });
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

  function postFrame(url, dir, msgType, frameShape) {
    const path = wsPathOf(url);
    if (!wsShouldPost(`${path}|${dir}|${msgType || "*"}`)) return;
    post({ method: "WS", url, status: 200, contentType: "application/json", ts: Date.now(),
      ws: { path, dir, msgType }, shape: frameShape });
  }

  async function bytesOf(data) {
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));   // the app may reuse its buffer
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    if (typeof Blob === "function" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    return null;
  }

  async function binaryFrame(url, dir, data, state) {
    const decoder = (state.decoders[dir] ||= binaryDecoder(protoShape));
    if (decoder.failed) return;
    const bytes = await bytesOf(data);
    if (!bytes) return;
    for (const f of decoder.push(bytes)) {
      if (f.shape) postFrame(url, dir, null, f.shape);
      else postFrame(url, dir, wsMessageType(f.value), shape(f.value, 0));
    }
    // Report an unknown encoding once per socket so the gap is visible.
    if (decoder.failed && !state.reported) { state.reported = true; uncaptured("WS", url, "ws-binary"); }
  }

  function wsFrame(url, dir, data, state) {
    if (typeof data !== "string") { binaryFrame(url, dir, data, state).catch(() => {}); return; }
    try {
      const value = parseJsonBody(data);            // null for heartbeats / protocol chatter
      if (value) postFrame(url, dir, wsMessageType(value), shape(value, 0));
    } catch { /* fail-open */ }
  }

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    const instrument = (ws, url) => {
      const state = { decoders: {}, reported: false };
      ws.addEventListener("message", (ev) => wsFrame(url, "in", ev.data, state));
      const origSend = ws.send;
      // Patch the INSTANCE, not the prototype: no global mutation, and an app
      // that replaces WebSocket.prototype.send later still works.
      ws.send = function (data) {
        try { wsFrame(url, "out", data, state); } catch { /* fail-open */ }
        return origSend.call(this, data);
      };
    };
    // A Proxy keeps `instanceof`, statics, `new.target` and subclassing working.
    window.WebSocket = new Proxy(OrigWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try { instrument(ws, new URL(String(args[0]), location.href).href); } catch { /* fail-open */ }
        return ws;
      },
    });
  }

  // ---- web workers ----
  // A worker has its own fetch, and wrapping its script would change its base
  // URL and trip the site's CSP. So the gap is reported, not silently ignored;
  // the Deep build captures it.
  for (const kind of ["Worker", "SharedWorker"]) {
    const Orig = window[kind];
    if (typeof Orig !== "function") continue;
    window[kind] = new Proxy(Orig, {
      construct(target, args, newTarget) {
        const w = Reflect.construct(target, args, newTarget);
        uncaptured("GET", String(args[0]), "web-worker");
        return w;
      },
    });
  }
})();
