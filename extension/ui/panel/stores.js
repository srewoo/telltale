// Telltale — Stores view: exactly what is kept, bulk export, backup, forget.
import { $, el, esc, ago, send, download, plural } from "../common.js";
import { app, refresh, showView, toast } from "./app.js";
import { specSection } from "./spec.js";

const fileSafe = (origin) => origin.replace(/[^a-z0-9]/gi, "_");

export function renderStores() {
  const { stats: s, policy, drifts, spec } = app.data;
  const h = s.health || {};
  const shapes = policy.redaction === "shapes";
  const used = s.quota?.usage ? `${(s.quota.usage / 1048576).toFixed(1)} MB` : "—";
  const rows = [
    ["Redaction mode", shapes ? "shapes-only" : "values", "ok"],
    ["Stored values", shapes ? "none" : "small samples", shapes ? "ok" : ""],
    ["Endpoints learned", s.endpoints, ""],
    ["Baselines pinned", s.baselines || 0, s.baselines ? "ok" : ""],
    ["Samples observed", s.samples, ""],
    ["Drift events", drifts.length, ""],
    ["Storage used", h.quota ? `${used} · ${Math.round((h.ratio || 0) * 100)}% of quota` : used, h.level === "ok" ? "" : "warn"],
    ["Last auto-backup", h.lastBackupAt ? `${ago(h.lastBackupAt)} ago` : "never", h.lastBackupAt ? "ok" : "warn"],
    ["Persistent storage", s.persisted ? "granted ✓" : "not granted", s.persisted ? "ok" : "warn"],
  ];
  const view = $("view-stores");
  view.innerHTML = `<h2 class="h">What Telltale stores</h2>
    <div class="note">Everything below is on this device only. No network egress.</div>
    ${rows.map(([k, v, flag]) => `<div class="ep-row static"><span class="path plain">${k}</span><span class="pct ${flag}">${esc(v)}</span></div>`).join("")}`;
  view.append(actions(), specSection(spec));
}

function actions() {
  const box = el("div", "acts-row");
  const add = (label, onclick, cls = "") => { const b = el("button", `btn ${cls}`, label); b.onclick = onclick; box.append(b); };
  add("⤓ All as OpenAPI", () => bulkExport("oas"));
  add("⤓ All as TS module", () => bulkExport("ts"));
  add("⤓ Backup JSON", exportBackup);
  add("⤓ Back up now", makeBackup);
  add("⤒ Restore", restoreBackup);
  add("Forget this origin", forgetOrigin, "danger");
  return box;
}

async function bulkExport(format) {
  const { origin, endpoints } = app.data;
  const r = await send({ type: "tt:exportBulk", origin, format });
  if (r?.error) { toast(r.error); return; }
  download(`telltale-${fileSafe(origin)}.${format === "ts" ? "module.ts" : "openapi.json"}`, r.code || "");
  toast(`Exported ${plural(endpoints.length, "endpoint")}`);
}

// A real restorable snapshot (schemas, origins, baselines), not the panel's view
// model — this file is the answer to "IndexedDB is the only copy".
export async function exportBackup() {
  const r = await send({ type: "tt:exportSnapshot" });
  if (!r?.snapshot) { toast("Backup failed"); return; }
  download(`telltale-${fileSafe(app.data.origin)}.json`, JSON.stringify(r.snapshot, null, 2), "application/json");
}
export async function makeBackup() {
  const r = await send({ type: "tt:makeBackup" });
  toast(r?.ok ? `Backed up ${plural(r.endpoints, "endpoint")}${r.slim ? " (schemas only — drift history dropped to fit)" : ""}` : "Backup failed");
  await refresh();
}
export async function restoreBackup() {
  const r = await send({ type: "tt:restoreBackup" });
  if (r?.error) { toast(r.error); return; }
  toast(`Restored ${plural(r.restored, "endpoint")}${r.skipped ? ` · ${r.skipped} already present` : ""}`);
  await refresh();
}
async function forgetOrigin() {
  await send({ type: "tt:forget", origin: app.data.origin });
  await refresh();
  showView("endpoints");
}
