// Telltale — Tier-2 deep capture via chrome.debugger (Chrome DevTools Protocol).
// Observes Network.* events for attached tabs, so it sees responses Tier-1's
// fetch/XHR patch cannot: service-worker-mediated, SSE, streaming, opaque.
// Cost (disclosed in UI): Chrome shows a persistent "debugging this tab" banner
// and it conflicts with an open DevTools session on the same tab.
import { buildShape, jsonish, parseGqlInfo, redactShape } from "./shape.js";

const PROTOCOL = "1.3";
const attached = new Map();   // tabId -> { origin }
const requests = new Map();   // `${tabId}:${requestId}` -> { method, url, postData, mimeType, status }

let onObservation = null;     // (origin, obs) => Promise
let redactionFor = null;      // (origin) => "shapes" | "values"

export function setupTier2(handlers) {
  onObservation = handlers.onObservation;
  redactionFor = handlers.redactionFor;
  if (chrome.debugger?.onEvent) {
    chrome.debugger.onEvent.addListener(handleEvent);
    chrome.debugger.onDetach.addListener((source, reason) => {
      if (source.tabId != null) attached.delete(source.tabId);
    });
  }
}

const originOfUrl = (url) => { try { return new URL(url).origin; } catch { return null; } };

export function isAttached(tabId) { return attached.has(tabId); }

export async function attach(tabId, origin) {
  if (attached.has(tabId)) return true;
  if (!chrome.debugger) return false;
  try {
    await attachRaw(tabId);
    await send(tabId, "Network.enable", {});
    attached.set(tabId, { origin });
    return true;
  } catch (e) {
    // Most common: DevTools already open on this tab → "Another debugger is
    // already attached". Surface as a soft failure; Tier-1 still runs.
    attached.delete(tabId);
    return false;
  }
}

export async function detach(tabId) {
  if (!attached.has(tabId)) return;
  attached.delete(tabId);
  await detachRaw(tabId);
}

function attachRaw(tabId) {
  return new Promise((res, rej) => chrome.debugger.attach({ tabId }, PROTOCOL,
    () => chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res()));
}
function detachRaw(tabId) {
  return new Promise((res) => chrome.debugger.detach({ tabId }, () => res()));
}
function send(tabId, method, params) {
  return new Promise((res, rej) => chrome.debugger.sendCommand({ tabId }, method, params,
    (r) => chrome.runtime.lastError ? rej(chrome.runtime.lastError) : res(r)));
}

async function handleEvent(source, method, params) {
  const tabId = source.tabId;
  if (tabId == null || !attached.has(tabId)) return;
  try {
    if (method === "Network.requestWillBeSent") {
      const r = params.request || {};
      requests.set(`${tabId}:${params.requestId}`, {
        method: r.method || "GET", url: r.url, postData: r.postData || null, mimeType: "", status: 0,
      });
    } else if (method === "Network.responseReceived") {
      const key = `${tabId}:${params.requestId}`;
      const rec = requests.get(key) || {};
      rec.mimeType = params.response?.mimeType || "";
      rec.status = params.response?.status || 0;
      rec.url = rec.url || params.response?.url;
      requests.set(key, rec);
    } else if (method === "Network.loadingFinished") {
      await finalize(tabId, params.requestId);
    } else if (method === "Network.eventSourceMessageReceived") {
      // SSE: each message carries a JSON-ish data field.
      await sseMessage(tabId, params);
    }
  } catch { /* fail-open */ }
}

async function finalize(tabId, requestId) {
  const key = `${tabId}:${requestId}`;
  const rec = requests.get(key);
  if (!rec) return;
  requests.delete(key);
  const origin = attached.get(tabId)?.origin;
  if (!origin) return;
  if (originOfUrl(rec.url) !== origin) return;  // only the bound origin
  if (!jsonish(rec.mimeType)) {
    await emit(origin, rec, { nonJson: true });
    return;
  }
  let body;
  try {
    const r = await send(tabId, "Network.getResponseBody", { requestId });
    body = r.base64Encoded ? atob(r.body) : r.body;
  } catch { return; }              // body unavailable (e.g. evicted) — skip
  let shape;
  try { shape = buildShape(JSON.parse(body)); } catch { await emit(origin, rec, { parseError: true }); return; }
  await emit(origin, rec, { shape });
}

async function sseMessage(tabId, params) {
  const origin = attached.get(tabId)?.origin;
  if (!origin) return;
  const data = params.data;
  if (typeof data !== "string" || !data.length) return;
  let shape;
  try { shape = buildShape(JSON.parse(data)); } catch { return; }
  // SSE keyed as a synthetic GET on the event-stream URL.
  const url = requests.get(`${tabId}:${params.requestId}`)?.url || `${origin}/sse`;
  await emit(origin, { method: "GET", url, status: 200, mimeType: "text/event-stream" }, { shape, sse: true });
}

async function emit(origin, rec, extra) {
  const obs = {
    method: (rec.method || "GET").toUpperCase(), url: rec.url, status: rec.status || 0,
    contentType: rec.mimeType || "", ts: Date.now(), tier: "cdp", ...extra,
  };
  const gql = parseGqlInfo(rec.postData);
  if (gql) obs.gql = gql;
  if (obs.shape && redactionFor && redactionFor(origin) === "shapes") redactShape(obs.shape);
  if (onObservation) await onObservation(origin, obs);
}
