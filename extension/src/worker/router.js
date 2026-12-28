// Telltale — message router. Two kinds of sender reach the worker, with very
// different privileges:
//   * extension pages (popup, side panel, options) may do anything,
//   * content scripts run inside websites and may only ask for their own policy
//     and report observations — always attributed to the origin Chrome says the
//     message came from, never to what the message claims.
import * as tier2 from "../lib/tier2.js";
import { capturePolicy, originOf } from "./policy.js";
import { handleObs } from "./pipeline.js";
import { originHandlers } from "./handlers-origins.js";
import { contractHandlers } from "./handlers-contracts.js";
import { storageHandlers } from "./handlers-storage.js";

const PAGE = { ...originHandlers, ...contractHandlers, ...storageHandlers };

const CONTENT = {
  "tt:getPolicy": async (_msg, { origin }) => ({ policy: await capturePolicy(origin) }),
  "tt:obs": async (msg, { origin, tabId }) => {
    // Deep Capture already sees this tab's traffic; counting it twice would skew
    // every statistic.
    if (!tier2.isAttached(tabId)) await handleObs(origin, msg.obs);
    return { ok: true };
  },
};

/** @returns {{handlers: object, ctx: object}|null} null for a sender we don't talk to */
export function authorize(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return null;
  if (sender.url?.startsWith(chrome.runtime.getURL(""))) return { handlers: PAGE, ctx: {} };
  const origin = sender.origin && sender.origin !== "null" ? sender.origin : originOf(sender.url);
  if (!sender.tab?.id || !/^https?:/.test(origin || "")) return null;
  return { handlers: CONTENT, ctx: { origin, tabId: sender.tab.id } };
}

async function route(msg, sender) {
  const auth = authorize(sender);
  if (!auth) return { error: "forbidden" };
  const type = msg?.type;
  if (typeof type !== "string" || !Object.hasOwn(auth.handlers, type)) return { error: "unknown" };
  try { return await auth.handlers[type](msg, auth.ctx); }
  catch (e) {
    console.error(`[telltale] ${type} failed`, e);
    return { error: String(e?.message || e) };
  }
}

export function registerRouter() {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    route(msg, sender).then(sendResponse);
    return true; // async response
  });
}
