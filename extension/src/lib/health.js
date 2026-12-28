// Telltale — response anomalies that are not about body shape: latency, error
// rate, and response headers. Pure state machines over small bounded windows;
// the worker persists the state and turns the returned events into drift rows.

const RECENT = 10;          // responses that make up "now"
const HISTORY = 60;         // responses that make up "normal"
const MIN_HISTORY = 20;
const SLOW_FACTOR = 3;
const SLOW_MIN_MS = 300;    // 3x of nothing is still nothing

const ERROR_WINDOW = 20;
const MIN_WINDOW = 10;
const ERROR_MIN = 4;
const ERROR_SHARE = 0.3;
const HEALTHY_SHARE = 0.05;

const HEADER_MIN_OBS = 10;
const MAX_HEADER_VALUES = 5;

const median = (list) => {
  const s = [...list].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const push = (list, v, max) => { list.push(v); return list.length > max ? list.shift() : undefined; };

/** Median of the last 10 responses against the 60 before them. Mutates `rec.perf`. */
export function trackLatency(rec, ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  const p = (rec.perf ||= { recent: [], history: [] });
  const aged = push(p.recent, Math.round(ms), RECENT);
  if (aged !== undefined) push(p.history, aged, HISTORY);
  if (p.history.length < MIN_HISTORY) return null;
  const now = median(p.recent), usual = median(p.history);
  if (now < usual * SLOW_FACTOR || now - usual < SLOW_MIN_MS) return null;
  return { type: "latency_spike", severity: "medium", path: "$latency", confidence: 100, seen: p.history.length,
    before: `${Math.round(usual)} ms`, after: `${Math.round(now)} ms (median of last ${RECENT})` };
}

export function latencyOf(rec) {
  const all = [...(rec.perf?.history || []), ...(rec.perf?.recent || [])];
  return all.length ? Math.round(median(all)) : null;
}

// Client mistakes (401 after logout, 404 for a deleted item) are not an unhealthy API.
const isFailure = (status) => status >= 500 || status === 429;

/** Failure share of the last 20 calls against everything before. Mutates `meta`. */
export function trackErrorRate(meta, status) {
  if (!status) return null;
  meta.window ||= []; meta.past ||= { n: 0, failed: 0 };
  const aged = push(meta.window, isFailure(status) ? 1 : 0, ERROR_WINDOW);
  if (aged !== undefined) { meta.past.n += 1; meta.past.failed += aged; }
  const failed = meta.window.reduce((a, b) => a + b, 0);
  const share = failed / meta.window.length;
  const usual = meta.past.n ? meta.past.failed / meta.past.n : 0;
  if (meta.window.length < MIN_WINDOW || failed < ERROR_MIN || share < ERROR_SHARE || usual > HEALTHY_SHARE) return null;
  return { type: "error_rate", severity: "high", path: "$status", confidence: 100, seen: meta.past.n + meta.window.length,
    before: `${Math.round(usual * 100)}% failing`, after: `${failed} of last ${meta.window.length} failed` };
}

const headerEvent = (name, type, severity, seen, before, after) =>
  ({ type, severity, path: `$headers.${name}`, confidence: 100, seen, before, after });

/** Contract-bearing headers only (see pickHeaders). Mutates `rec.headers`. */
export function trackHeaders(rec, headers) {
  if (!headers) return [];
  const events = [];
  const h = (rec.headers ||= { n: 0, seen: {}, values: {} });
  for (const name of ["deprecation", "sunset"]) {
    if (headers[name] && !h.seen[name]) {
      events.push(headerEvent(name, "deprecated", "medium", h.n, "(not announced)", `${name}: ${headers[name]}`));
    }
  }
  for (const name of ["api-version", "x-api-version"]) {
    const known = h.values[name] || [];
    if (known.length && !headers[name] && h.seen[name] === h.n && h.n >= HEADER_MIN_OBS) {
      events.push(headerEvent(name, "header_changed", "low", h.n, known.join(", "), "(absent)"));
    } else if (known.length && headers[name] && !known.includes(headers[name])) {
      events.push(headerEvent(name, "header_changed", "medium", h.n, known.join(", "), headers[name]));
    }
  }
  h.n += 1;
  for (const [name, value] of Object.entries(headers)) {
    h.seen[name] = (h.seen[name] || 0) + 1;
    const known = (h.values[name] ||= []);
    if (!known.includes(value)) push(known, value, MAX_HEADER_VALUES);
  }
  return events;
}

/** A JSON endpoint that answered successfully with something else (a login page, usually). */
export function contentTypeEvent(rec, obs) {
  const type = obs.headers?.["content-type"] || String(obs.contentType || "").split(";")[0].trim();
  if (!obs.nonJson || !type || !rec?.schema || obs.status < 200 || obs.status >= 300) return null;
  return headerEvent("content-type", "content_type_changed", "high", rec.schema.observations, "JSON", type);
}
