// Telltale — endpoint signature & path normalization (6.1).
// Signature = METHOD + normalized-path + query-shape + status-class, except:
//   GraphQL   — keys by operation name+type (never URL)
//   WebSocket — keys by socket path + direction + message type
//   gRPC-web  — keys by the gRPC method path

const reNumeric = /^\d+$/;
const reUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reUlid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const reLongHash = /^[0-9a-f]{16,}$/i;
const reMixed = /\d/; // segment containing digits + non-digits (e.g. order-12ab)

function isDynamic(seg) {
  if (reNumeric.test(seg)) return true;
  if (reUuid.test(seg)) return true;
  if (reUlid.test(seg)) return true;
  if (reLongHash.test(seg)) return true;
  // long, high-entropy mixed token
  if (seg.length >= 12 && reMixed.test(seg) && /[a-z]/i.test(seg)) return true;
  return false;
}

export function normalizePath(pathname) {
  const parts = pathname.split("/").map((seg) => {
    if (!seg) return seg;
    const decoded = (() => { try { return decodeURIComponent(seg); } catch { return seg; } })();
    return isDynamic(decoded) ? "{param}" : decoded;
  });
  return parts.join("/") || "/";
}

// ---- query parameters in endpoint identity (6.1) ----------------------------
// Two responses from `/search?type=user` and `/search?type=order` are usually
// two different contracts, and folding them into one signature produces a
// meaningless union. But keying on full query strings explodes cardinality
// (every `?page=` value becomes its own endpoint). So:
//   * parameter NAMES always participate — a different parameter set is a
//     different call shape,
//   * parameter VALUES participate only for known discriminators, which select
//     *what* is returned rather than *which page/slice* of it.
export const DISCRIMINATORS = [
  "type", "kind", "mode", "view", "format", "tab", "variant", "resource",
  "entity", "scope", "expand", "include", "fields", "group_by", "groupby",
];
const MAX_QUERY_KEYS = 12;
const MAX_VALUE_LEN = 32;

// Mutable so the worker can apply the user's configured list (same pattern as
// the CONF thresholds object).
let discriminators = new Set(DISCRIMINATORS);

export function setDiscriminators(list) {
  discriminators = new Set((Array.isArray(list) ? list : DISCRIMINATORS)
    .map((s) => String(s).trim().toLowerCase()).filter(Boolean));
}
export function getDiscriminators() { return [...discriminators]; }

/**
 * Stable key for a URL's query string. Empty string when there is no query, so
 * signatures for query-less endpoints are unchanged.
 */
export function queryKey(search) {
  if (!search || search === "?") return "";
  let sp;
  try { sp = new URLSearchParams(search); } catch { return ""; }
  const names = [...new Set([...sp.keys()])].filter(Boolean).sort().slice(0, MAX_QUERY_KEYS);
  if (!names.length) return "";
  return names.map((n) => {
    if (!discriminators.has(n.toLowerCase())) return n;
    const v = String(sp.get(n) ?? "").slice(0, MAX_VALUE_LEN);
    return `${n}=${v}`;
  }).join("&");
}

// Infer an environment tag from a hostname (F12). User can override.
export function inferEnv(origin) {
  let host = origin;
  try { host = new URL(origin).host; } catch { /* keep */ }
  if (/(^|[.-])(localhost|127\.0\.0\.1)|(:\d+)$|\.local$|\.test$/.test(host)) return "dev";
  if (/(^|[.-])(dev|develop)([.-]|$)/.test(host)) return "dev";
  if (/(^|[.-])(stg|stag|staging|qa|uat|preprod|pre-prod)([.-]|$)/.test(host)) return "staging";
  return "prod";
}

export function statusClass(status) {
  if (!status) return "0xx";
  return `${Math.floor(status / 100)}xx`;
}

function gqlName(gql) {
  return gql.name || (gql.hash ? `persisted:${gql.hash.slice(0, 8)}` : "anonymous");
}

// Split a URL into API host + normalized path + query key once. A page often
// talks to several APIs, and `/v1/users` on two of them is two contracts. The
// host is only recorded when it differs from the page's own, which keeps
// same-origin signatures identical to earlier versions.
function urlParts(url, originHost) {
  try {
    const u = new URL(url);
    return { host: u.host && u.host !== originHost ? u.host : "", path: normalizePath(u.pathname), q: queryKey(u.search) };
  } catch { return { host: "", path: url, q: "" }; }
}

// Identity without status class, plus how to describe it.
function identify(obs, originHost) {
  const { host, path: urlPath, q } = urlParts(obs.url, originHost);
  const at = host ? `${host}|` : "";
  const apiHost = host || undefined;

  if (obs.ws) {
    // One contract per (socket path, direction, message type) — the WebSocket
    // equivalent of GraphQL operation keying.
    const path = obs.ws.path || "/";
    const dir = obs.ws.dir === "out" ? "out" : "in";
    const msgType = obs.ws.msgType || null;
    return { key: `ws|${originHost}|${at}${path}|${dir}|${msgType || "*"}`, kind: "websocket", host: apiHost, path,
      label: `WS ${dir === "in" ? "▾" : "▴"} ${host}${path}${msgType ? ` · ${msgType}` : ""}`,
      method: dir === "in" ? "WS◂" : "WS▸", op: `${dir}|${path}|${msgType || "*"}`, ws: { dir, msgType } };
  }
  if (obs.grpc) {
    const path = obs.grpc.path || "/";
    return { key: `grpc|${originHost}|${at}${path}`, kind: "grpc", host: apiHost, path,
      label: `gRPC ${host}${path}`, method: "gRPC", op: path };
  }
  if (obs.gql) {
    const kind = obs.gql.kind || "query", name = gqlName(obs.gql);
    return { key: `gql|${originHost}|${at}${kind}|${name}`, kind: "graphql", host: apiHost,
      label: `${kind} ${name}${host ? ` @ ${host}` : ""}`, op: `${kind} ${name}` };
  }
  const query = q ? `?${q}` : "";
  return { key: `rest|${originHost}|${obs.method}|${at}${urlPath}${q ? `|${query}` : ""}`, kind: "rest", host: apiHost,
    label: `${obs.method} ${host}${urlPath}${query}`, method: obs.method, path: urlPath, query: q || undefined };
}

// Build a stable signature id + human label for an observation.
export function signatureFor(obs, originHost) {
  const { key, ...rest } = identify(obs, originHost);
  // Socket frames have no status of their own.
  if (obs.ws) return { id: key, statusClass: "2xx", ...rest };
  const cls = statusClass(obs.status);
  return { id: `${key}|${cls}`, statusClass: cls, ...rest };
}

// Group key ignoring status class — used to detect status-code drift for the
// "same request shape" (6.4).
export function shapeKey(obs, originHost) { return identify(obs, originHost).key; }
