// Telltale — endpoint signature & path normalization (6.1).
// Signature = METHOD + normalized-path + status-class, except GraphQL which
// keys by operation name+type (never URL).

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

// Infer an environment tag from a hostname (F12). User can override.
export function inferEnv(origin) {
  let host = origin;
  try { host = new URL(origin).host; } catch { /* keep */ }
  if (/(^|[.\-])(localhost|127\.0\.0\.1)|(:\d+)$|\.local$|\.test$/.test(host)) return "dev";
  if (/(^|[.\-])(dev|develop)([.\-]|$)/.test(host)) return "dev";
  if (/(^|[.\-])(stg|stag|staging|qa|uat|preprod|pre-prod)([.\-]|$)/.test(host)) return "staging";
  return "prod";
}

export function statusClass(status) {
  if (!status) return "0xx";
  return `${Math.floor(status / 100)}xx`;
}

// Build a stable signature id + human label for an observation.
export function signatureFor(obs, originHost) {
  const cls = statusClass(obs.status);
  if (obs.gql) {
    const kind = obs.gql.kind || "query";
    const name = obs.gql.name || (obs.gql.hash ? `persisted:${obs.gql.hash.slice(0, 8)}` : "anonymous");
    const id = `gql|${originHost}|${kind}|${name}|${cls}`;
    return { id, label: `${kind} ${name}`, kind: "graphql", statusClass: cls };
  }
  let path = "/";
  try { path = normalizePath(new URL(obs.url).pathname); }
  catch { path = obs.url; }
  const id = `rest|${originHost}|${obs.method}|${path}|${cls}`;
  return { id, label: `${obs.method} ${path}`, kind: "rest", statusClass: cls,
    method: obs.method, path };
}

// Group key ignoring status class — used to detect status-code drift for the
// "same request shape" (6.4).
export function shapeKey(obs, originHost) {
  if (obs.gql) {
    const kind = obs.gql.kind || "query";
    const name = obs.gql.name || (obs.gql.hash ? `persisted:${obs.gql.hash.slice(0, 8)}` : "anonymous");
    return `gql|${originHost}|${kind}|${name}`;
  }
  let path = "/";
  try { path = normalizePath(new URL(obs.url).pathname); } catch { path = obs.url; }
  return `rest|${originHost}|${obs.method}|${path}`;
}
