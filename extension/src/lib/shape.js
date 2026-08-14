// Telltale — structural shape extraction, shared by Tier-2 (background) and
// mirrored by the Tier-1 interceptor (which can't import as a MAIN-world
// classic script). Keep buildShape() in sync with src/interceptor.js.
const MAX_DEPTH = 12, MAX_KEYS = 200, MAX_ARR = 200, MAX_STR = 64;

const reEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const reUrl = /^https?:\/\//;
const reUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isISO = (s) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s);

export const jsonish = (ct) => !!ct && /[+/]json\b/i.test(ct);

export function buildShape(v, depth = 0) {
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
export function redactShape(node) {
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
export function redactPII(node, name) {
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

export function wsMessageType(v) {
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
export function parseJsonBody(body) {
  if (typeof body !== "string") return null;
  const s = body.trim();
  if (!s || (s[0] !== "{" && s[0] !== "[")) return null;
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? v : null;
  } catch { return null; }
}

// Parse GraphQL operation info from a request body.
export function parseGqlInfo(reqBody) {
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
