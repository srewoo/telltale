// Telltale — Tier-2 deep capture via chrome.debugger (Chrome DevTools Protocol).
// Observes Network.* events for attached tabs, so it sees responses Tier-1's
// page patch cannot: service-worker-mediated, SSE, streaming, opaque, requests
// made inside web workers, and sockets opened before injection.
// Cost (disclosed in UI): Chrome shows a persistent "debugging this tab" banner
// and it conflicts with an open DevTools session on the same tab.
import { buildShape, jsonish, parseGqlInfo, redactShape, wsMessageType, parseJsonBody, pickHeaders } from "./shape.js";
import { isGrpcWeb, isGrpcWebText, grpcShape, protoShape, grpcPathOf, b64ToBytes } from "./grpc.js";
import { binaryDecoder } from "./binary.js";

const PROTOCOL = "1.3";
const MAX_INFLIGHT = 2000;    // requests that never finish must not accumulate
const WORKER_TARGETS = new Set(["worker", "shared_worker", "service_worker"]);
// Resource types a script asked for, as opposed to documents, images and code.
const API_TYPES = new Set(["XHR", "Fetch", "EventSource"]);

const attached = new Map();   // tabId -> { origin }
const requests = new Map();   // key -> request record
const sockets = new Map();    // key -> { url, decoders }

let onObservation = null;     // (origin, obs) => Promise
let policyFor = null;         // (origin) => { redaction, salt } (may be async)

export function setupTier2(handlers) {
  onObservation = handlers.onObservation;
  policyFor = handlers.policyFor;
  if (chrome.debugger?.onEvent) {
    chrome.debugger.onEvent.addListener(handleEvent);
    chrome.debugger.onDetach.addListener((source) => {
      if (source.tabId != null) forgetTab(source.tabId);
    });
  }
}

function forgetTab(tabId) {
  attached.delete(tabId);
  for (const map of [requests, sockets]) {
    for (const key of map.keys()) if (key.startsWith(`${tabId}:`)) map.delete(key);
  }
}

const originOfUrl = (url) => { try { return new URL(url).origin; } catch { return null; } };

export function isAttached(tabId) { return attached.has(tabId); }

export async function attach(tabId, origin) {
  if (attached.has(tabId)) {
    attached.get(tabId).origin = origin;      // the tab may have navigated to another enabled site
    return true;
  }
  if (!chrome.debugger) return false;
  try {
    await attachRaw(tabId);
    await send({ tabId }, "Network.enable", {});
    attached.set(tabId, { origin });
  } catch {
    // Most common: DevTools already open on this tab → "Another debugger is
    // already attached". Surface as a soft failure; Tier-1 still runs.
    attached.delete(tabId);
    return false;
  }
  // Workers are separate targets. Needs Chrome 125 for flat sessions; without it
  // everything else still works.
  await send({ tabId }, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  return true;
}

export async function detach(tabId) {
  if (!attached.has(tabId)) return;
  forgetTab(tabId);
  await detachRaw(tabId);
}

function attachRaw(tabId) {
  return /** @type {Promise<void>} */ (new Promise((res, rej) => chrome.debugger.attach({ tabId }, PROTOCOL,
    () => chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res())));
}
function detachRaw(tabId) {
  return /** @type {Promise<void>} */ (new Promise((res) => chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; res(); })));
}
function send(target, method, params) {
  return new Promise((res, rej) => chrome.debugger.sendCommand(target, method, params,
    (r) => chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res(r)));
}

// ---- event routing ----------------------------------------------------------
const HANDLERS = {
  "Target.attachedToTarget": async (source, p) => {
    if (WORKER_TARGETS.has(p.targetInfo?.type)) await send({ tabId: source.tabId, sessionId: p.sessionId }, "Network.enable", {});
  },
  "Network.requestWillBeSent": (source, p, key) => {
    const r = p.request || {};
    if (requests.size >= MAX_INFLIGHT) requests.delete(requests.keys().next().value);
    requests.set(key, { method: r.method || "GET", url: r.url, postData: r.postData || null, hasBody: !!r.hasPostData, mimeType: "", status: 0,
      type: p.type, page: originOfUrl(p.documentURL), started: p.timestamp });
  },
  "Network.responseReceived": (source, p, key) => {
    const rec = requests.get(key);
    if (!rec) return;
    rec.mimeType = p.response?.mimeType || "";
    rec.status = p.response?.status || 0;
    rec.headers = p.response?.headers || {};
    rec.responded = p.timestamp;
  },
  "Network.loadingFinished": finalize,
  "Network.loadingFailed": (source, p, key) => { requests.delete(key); },
  "Network.eventSourceMessageReceived": sseMessage,
  "Network.webSocketCreated": (source, p, key) => { sockets.set(key, { url: p.url, decoders: {} }); },
  "Network.webSocketFrameReceived": (source, p, key) => wsFrame(source, p, key, "in"),
  "Network.webSocketFrameSent": (source, p, key) => wsFrame(source, p, key, "out"),
  "Network.webSocketClosed": (source, p, key) => { sockets.delete(key); },
};

async function handleEvent(source, method, params) {
  if (source.tabId == null || !attached.has(source.tabId) || !Object.hasOwn(HANDLERS, method)) return;
  try { await HANDLERS[method](source, params, `${source.tabId}:${source.sessionId || ""}:${params.requestId}`); }
  catch { /* fail-open */ }
}

/**
 * Is this request part of the watched page's API traffic? The page's own origin
 * decides, not the API's: an app on app.example.com calling api.example.com is
 * exactly what we want. Frames of other sites are not.
 */
function belongs(source, rec) {
  const { origin } = attached.get(source.tabId) || {};
  if (!origin) return false;
  if (originOfUrl(rec.url) === origin) return true;
  return API_TYPES.has(rec.type) && (rec.page === origin || !!source.sessionId);
}

async function finalize(source, params, key) {
  const rec = requests.get(key);
  if (!rec) return;
  requests.delete(key);
  if (!belongs(source, rec)) return;
  const { origin } = attached.get(source.tabId);

  const grpc = isGrpcWeb(rec.mimeType);
  if (!grpc && !jsonish(rec.mimeType)) { await emit(origin, rec, { nonJson: true }); return; }

  // CDP omits the body from the event when it wasn't a plain string.
  if (!rec.postData && rec.hasBody) {
    rec.postData = await send({ ...source }, "Network.getRequestPostData", { requestId: params.requestId })
      .then((r) => r.postData, () => null);
  }
  let body;
  try { body = await send({ ...source }, "Network.getResponseBody", { requestId: params.requestId }); }
  catch { return; }              // body unavailable (e.g. evicted) — skip
  if (grpc) { await emitGrpc(origin, rec, body); return; }
  try {
    const text = body.base64Encoded ? new TextDecoder().decode(b64ToBytes(body.body)) : body.body;
    await emit(origin, rec, { shape: buildShape(JSON.parse(text)) });
  } catch { await emit(origin, rec, { parseError: true }); }
}

// gRPC-web: framed protobuf (or JSON). CDP hands us the raw body.
async function emitGrpc(origin, rec, body) {
  const bytes = body.base64Encoded || isGrpcWebText(rec.mimeType) ? b64ToBytes(body.body) : new TextEncoder().encode(String(body.body));
  if (!bytes) return;
  const g = grpcShape(bytes, rec.mimeType);
  const extra = { grpc: { path: grpcPathOf(rec.url), ...(g.frames ? { frames: g.frames } : {}) } };
  if (g.json) extra.shape = buildShape(g.json);
  else if (g.shape) extra.shape = g.shape;
  else if (g.parseError) extra.parseError = true;
  else extra.nonJson = true;
  await emit(origin, rec, extra);
}

async function sseMessage(source, params, key) {
  const { origin } = attached.get(source.tabId);
  const rec = requests.get(key);
  if (rec && !belongs(source, rec)) return;
  const value = parseJsonBody(params.data);
  if (!value) return;
  // SSE keyed as a synthetic GET on the event-stream URL.
  await emit(origin, { method: "GET", url: rec?.url || `${origin}/sse`, status: 200, mimeType: "text/event-stream" },
    { shape: buildShape(value), sse: true });
}

// WebSocket frames (B5). Tier-1 patches the page's WebSocket constructor; this
// path additionally covers sockets opened before injection or from a worker.
async function wsFrame(source, params, key, dir) {
  const { origin } = attached.get(source.tabId);
  const socket = sockets.get(key);
  const payload = params.response?.payloadData;
  if (!socket || typeof payload !== "string") return;

  let frames;
  if (params.response.opcode === 2) {
    const decoder = (socket.decoders[dir] ||= binaryDecoder(protoShape));
    frames = decoder.push(b64ToBytes(payload) || new Uint8Array());
  } else {
    const value = parseJsonBody(payload);
    frames = value ? [{ value }] : [];
  }
  let path = "/";
  try { path = new URL(socket.url).pathname; } catch { /* keep */ }
  for (const f of frames) {
    await emit(origin, { method: "WS", url: socket.url, status: 200, mimeType: "application/json" }, {
      shape: f.shape || buildShape(f.value),
      ws: { path, dir, msgType: f.shape ? null : wsMessageType(f.value) },
    });
  }
}

const headerReader = (headers) => {
  const lower = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return (name) => lower[name] ?? null;
};

async function emit(origin, rec, extra) {
  const obs = {
    method: (rec.method || "GET").toUpperCase(), url: rec.url, status: rec.status || 0,
    contentType: rec.mimeType || "", ts: Date.now(), tier: "cdp", ...extra,
  };
  if (rec.headers) obs.headers = pickHeaders(headerReader(rec.headers));
  // CDP timestamps are monotonic seconds.
  if (rec.started && rec.responded) obs.ms = Math.round((rec.responded - rec.started) * 1000);
  const gql = parseGqlInfo(rec.postData);
  if (gql) obs.gql = gql;
  // Request-body shape (B4) — CDP gives us postData directly.
  const reqJson = parseJsonBody(rec.postData);
  if (reqJson) obs.reqShape = buildShape(reqJson);
  await redact(origin, obs);
  if (onObservation) await onObservation(origin, obs);
}

// Redaction is applied again in the worker before persistence; doing it here
// too keeps raw values out of the in-memory queue on shapes-only origins.
async function redact(origin, obs) {
  if (!policyFor) return;
  let policy;
  try { policy = await policyFor(origin); } catch { policy = {}; }
  if (policy?.redaction === "values") return;
  if (obs.shape) redactShape(obs.shape, { salt: policy?.salt });
  if (obs.reqShape) redactShape(obs.reqShape, { salt: policy?.salt });
}
