// Telltale — helpers shared by every UI surface.

/** Ask the worker. Never rejects: a failure comes back as `{ error }`. */
export const send = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) =>
  resolve(chrome.runtime.lastError ? { error: chrome.runtime.lastError.message } : r ?? { error: "no response" })));

export const $ = (id) => document.getElementById(id);

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/**
 * Escape for HTML text and quoted attributes. Endpoint paths, field names and
 * enum values all come from API responses, so every one of them passes through
 * here before it reaches innerHTML.
 */
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** Create an element; `html` must already be escaped. */
export function el(tag, cls, html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  if (tag === "button") e.type = "button";
  return e;
}

export function ago(ts) {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  return m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
export const trimPath = (p) => String(p).replace(/^\$\.?/, "") || "$";
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Keep a switch's look and what a screen reader announces in step. */
export function setSwitch(sw, on) {
  sw.classList.toggle("off", !on);
  sw.setAttribute("aria-checked", String(!!on));
}
export const isOn = (sw) => !sw.classList.contains("off");

export async function initTheme(button) {
  const root = document.documentElement;
  button.onclick = async () => {
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    await chrome.storage.local.set({ ttTheme: root.dataset.theme });
  };
  const { ttTheme } = await chrome.storage.local.get("ttTheme");
  root.dataset.theme = ttTheme || "light";
}

/**
 * Ask for access to one site. Browsers only honour this inside a user gesture,
 * which is why it runs in the UI and not in the worker.
 */
export async function grantHostAccess(origin) {
  let granted = false;
  try { granted = await chrome.permissions.request({ origins: [`${origin}/*`] }); } catch { /* declined */ }
  if (granted) await send({ type: "tt:syncInjection" });
  return granted;
}

export function download(name, text, type = "text/plain") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  URL.revokeObjectURL(a.href);
}
