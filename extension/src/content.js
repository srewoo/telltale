// GENERATED FILE — DO NOT EDIT.
// Source: extension/src/content.template.js + the lib/ modules it inlines.
// Regenerate with: npm run gen
// Telltale — content script (ISOLATED world). SOURCE TEMPLATE.
// Receives observations from the MAIN-world interceptor over a private channel,
// applies the per-origin enable + redaction policy EARLY, and relays what
// survives to the background service worker.
(() => {
  "use strict";
  const origin = location.origin;
  const MAX_WAITING = 200;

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
