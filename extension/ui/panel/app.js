// Telltale — side panel core: current state, view switching, toasts, and the
// actions several views share.
import { $, send, grantHostAccess } from "../common.js";

export const tabId = Number(new URLSearchParams(location.search).get("tabId"));

/** `data` is the worker's panel payload; views read it, only refresh() writes it. */
export const app = { data: null, render: () => {} };

export async function refresh() {
  app.data = await send({ type: "tt:panelData", tabId });
  app.render();
}

const TAB_FOR = { drift: "drift", endpoints: "endpoints", stores: "stores", diff: "drift", export: "endpoints", spec: "stores" };
export function showView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));
  document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.view === TAB_FOR[name])));
}

let toastTimer, undoAction = null;
export function toast(msg, undo = null) {
  undoAction = undo;
  $("toastMsg").textContent = msg;
  $("toastUndo").style.display = undo ? "" : "none";
  $("toast").classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("show"), 5000);
}
export function wireToast() {
  $("toastUndo").onclick = async () => {
    const undo = undoAction; undoAction = null;
    $("toast").classList.remove("show");
    if (undo) await undo();
  };
}

export async function setEnabled(on) {
  const { origin, capture } = app.data;
  if (on && !capture?.hostGranted && !(await grantHostAccess(origin))) {
    toast("Site access declined — Telltale can't watch this site.");
    return;
  }
  const r = await send({ type: "tt:setEnabled", origin, enabled: on });
  await refresh();
  // The interceptor has to beat the page's own scripts, so this reload is
  // required, not cosmetic.
  if (r?.needsReload) toast("Reload this tab to start capturing.");
}

export async function enableDeepCapture() {
  if (!app.data?.origin) return;
  if (!app.data.capture?.deepCaptureAvailable) {
    toast("Deep Capture requires the separate “Telltale Deep” build.");
    return;
  }
  if (!app.data.policy.enabled) await setEnabled(true);
  const r = await send({ type: "tt:setTier2", origin: app.data.origin, enabled: true });
  toast(r?.error || "Deep capture enabled — Chrome shows a debugging banner.");
  await refresh();
}
