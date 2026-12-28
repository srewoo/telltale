// Telltale — options page. Global prefs (chrome.storage.local) + per-origin
// management (via the background DB).
import { $, esc, send, setSwitch, isOn, initTheme, grantHostAccess, trimPath } from "./common.js";

const DEFAULTS = { redactDefault: "shapes", notifyFloor: "high", pii: false, ttAutoBackup: true, ttFingerprints: true };
const bare = (origin) => origin.replace(/^https?:\/\//, "");

(async () => {
  initTheme($("theme"));
  const s = { ...DEFAULTS, ...(await chrome.storage.local.get([...Object.keys(DEFAULTS), "ttPresence", "ttMinObs"])) };
  $("redactDefault").value = s.redactDefault;
  $("notifyFloor").value = s.notifyFloor;
  setSwitch($("piiSw"), s.pii);
  setSwitch($("autoBackupSw"), s.ttAutoBackup !== false);
  setSwitch($("fingerprintSw"), s.ttFingerprints !== false);
  $("presence").value = Math.round((typeof s.ttPresence === "number" ? s.ttPresence : 0.9) * 100);
  $("minObs").value = typeof s.ttMinObs === "number" ? s.ttMinObs : 10;
  loadDiscriminators();
  loadStorage();
  loadOrigins();
})();

// ---- preferences ----
const onToggle = (id, save) => { $(id).onclick = () => { const on = !isOn($(id)); setSwitch($(id), on); save(on); }; };
onToggle("piiSw", (on) => chrome.storage.local.set({ pii: on }));
onToggle("autoBackupSw", (on) => chrome.storage.local.set({ ttAutoBackup: on }));
onToggle("fingerprintSw", (on) => send({ type: "tt:setFingerprints", enabled: on }));
$("redactDefault").onchange = (e) => chrome.storage.local.set({ redactDefault: e.target.value });
$("notifyFloor").onchange = (e) => chrome.storage.local.set({ notifyFloor: e.target.value });

const clampInput = (input, lo, hi, fallback) => {
  const v = Math.min(hi, Math.max(lo, Number(input.value) || fallback));
  input.value = v;
  return v;
};
$("presence").onchange = (e) => send({ type: "tt:setThresholds", presence: clampInput(e.target, 50, 100, 90) / 100 });
$("minObs").onchange = (e) => send({ type: "tt:setThresholds", minObs: clampInput(e.target, 3, 100, 10) });

// ---- endpoint identity: query discriminators (6.1) ----
async function loadDiscriminators() {
  const r = await send({ type: "tt:getDiscriminators" });
  $("discriminators").value = (r?.list || []).join(", ");
}
$("discriminators").onchange = async (e) => {
  const list = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
  const r = await send({ type: "tt:setDiscriminators", list });
  if (r?.list) e.target.value = r.list.join(", ");
};

// ---- durability (§12) ----
const fmtBytes = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round((n || 0) / 1024)} KB`;

function storageWarning(h) {
  if (h.eviction?.lost) {
    return `⚠ Learned contracts were lost — ${h.eviction.was} endpoints are gone from IndexedDB. ` +
      (h.eviction.hasBackup ? "Restore is available." : "No backup was available to restore.");
  }
  const full = `Storage is ${Math.round((h.ratio || 0) * 100)}% full`;
  if (h.level === "critical") return `⚠ ${full} — eviction is likely. Back up and forget origins you no longer watch.`;
  return h.level === "warn" ? `${full}.` : "";
}
async function loadStorage() {
  const h = await send({ type: "tt:storageHealth" });
  if (h?.usage == null) { $("backupLbl").textContent = "unavailable"; return; }
  $("storageLbl").textContent = `Storage — ${fmtBytes(h.usage)}${h.quota ? ` of ${fmtBytes(h.quota)}` : ""}`;
  $("backupLbl").textContent = h.backup
    ? `Last backup ${new Date(h.backup.ts).toLocaleString()} · ${h.backup.endpoints} endpoints${h.backup.slim ? " (schemas only)" : ""}`
    : "No backup yet";
  $("storageWarn").textContent = storageWarning(h);
}
// Action feedback lives in its own line: loadStorage() rewrites #storageWarn
// from the current health, which would otherwise erase the confirmation.
const status = (msg) => { $("storageStatus").textContent = msg; };
$("backupNowBtn").onclick = async () => {
  const r = await send({ type: "tt:makeBackup" });
  status(r?.ok
    ? `✓ Backed up ${r.endpoints} endpoints${r.slim ? " (schemas only — drift history dropped to fit)" : ""}.`
    : `⚠ Backup failed.`);
  await loadStorage();
};
$("restoreNowBtn").onclick = async () => {
  const r = await send({ type: "tt:restoreBackup" });
  status(r?.error ? `⚠ ${r.error}` : `✓ Restored ${r.restored} endpoints${r.skipped ? ` (${r.skipped} already present)` : ""}.`);
  await loadStorage();
  loadOrigins();
};

// ---- origins ----
$("addBtn").onclick = async () => {
  const raw = $("addOrigin").value.trim();
  if (!raw) return;
  let origin;
  try { origin = new URL(raw).origin; } catch { /* reported below */ }
  if (!origin || !/^https?:/.test(origin)) { $("addWarn").textContent = "⚠ Enter a full origin, e.g. https://api.example.com"; return; }
  if (!(await grantHostAccess(origin))) { $("addWarn").textContent = `⚠ Access to ${origin} was declined — capture can't run there.`; return; }
  await send({ type: "tt:addOrigin", origin });
  $("addOrigin").value = "";
  $("addWarn").textContent = `✓ Watching ${origin}. Reload any open tab on that origin to start capturing.`;
  loadOrigins();
};

const ENVS = ["prod", "staging", "dev"];
const option = (value, label, selected) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

// "capturing" is only true with a live host grant; without it the origin is
// enabled but inert, and saying "capturing" would be a lie.
function stateOf(o) {
  if (o.denied) return "blocked";
  if (!o.enabled) return "paused";
  if (!o.hostGranted) return "access revoked";
  return o.registered ? "capturing" : "registering…";
}

async function loadOrigins() {
  const { origins = [] } = await send({ type: "tt:listOrigins" });
  const options = (chosen) => origins.map((o) => option(o.origin, `${o.env} · ${bare(o.origin)}`, o.origin === chosen)).join("");
  $("envA").innerHTML = options(origins[0]?.origin);
  $("envB").innerHTML = options((origins[1] || origins[0])?.origin);
  const list = $("originList");
  list.innerHTML = origins.length ? "" : `<div class="muted">No origins yet. Visit a site and enable capture from the popup.</div>`;
  list.append(...origins.map(originRow));
}

function originRow(o) {
  const row = document.createElement("div");
  row.className = "opt-row";
  row.innerHTML = `<div><div class="lbl mono small">${esc(bare(o.origin))}</div>
      <div class="sub">${Number(o.endpoints)} endpoints · ${stateOf(o)} · ${o.redaction === "values" ? "values" : "shapes-only"}</div></div>
    <div class="origin-acts">
      <select class="tinput env" aria-label="Environment of ${esc(bare(o.origin))}">${ENVS.map((e) => option(e, e, o.env === e)).join("")}</select>
      <button type="button" class="btn sm tog" ${o.denied ? "disabled" : ""}>${o.enabled ? "Pause" : "Resume"}</button>
      <button type="button" class="btn sm block">${o.denied ? "Unblock" : "Block"}</button>
      <button type="button" class="btn sm danger forget">Forget</button></div>`;
  const act = (cls, run) => { row.querySelector(cls).onclick = async () => { await run(); loadOrigins(); }; };
  row.querySelector(".env").onchange = (e) => send({ type: "tt:setEnv", origin: o.origin, env: e.target.value });
  act(".block", () => send({ type: "tt:setBlocked", origin: o.origin, blocked: !o.denied }));
  act(".forget", () => send({ type: "tt:forget", origin: o.origin }));
  act(".tog", async () => {
    if (!o.enabled && !o.hostGranted && !(await grantHostAccess(o.origin))) {
      $("addWarn").textContent = `⚠ Access to ${o.origin} was declined.`;
      return;
    }
    await send({ type: "tt:setEnabled", origin: o.origin, enabled: !o.enabled });
  });
  return row;
}

// ---- environment comparison (F13) ----
const resultRow = (label, sub, value = "") => `<div class="opt-row"><div><div class="lbl mono small">${esc(label)}</div>
  <div class="sub">${esc(sub)}</div></div>${value ? `<div class="mono small">${esc(value)}</div>` : ""}</div>`;

$("cmpBtn").onclick = async () => {
  const originA = $("envA").value, originB = $("envB").value;
  const out = $("envResult");
  if (!originA || !originB || originA === originB) { out.innerHTML = `<div class="muted">Pick two different origins.</div>`; return; }
  const d = await send({ type: "tt:envDiff", originA, originB });
  if (d.error) { out.innerHTML = `<div class="muted">${esc(d.error)}</div>`; return; }
  const rows = [
    ...(d.matched || []).flatMap((m) => m.divergences.map((x) =>
      resultRow(`${m.label} · ${trimPath(x.path)}`, x.kind.replace(/_/g, " "), `${x.a} → ${x.b}`))),
    ...(d.onlyA || []).map((o) => resultRow(o.label, "only in A")),
    ...(d.onlyB || []).map((o) => resultRow(o.label, "only in B")),
  ];
  out.innerHTML = rows.join("") || `<div class="muted">No divergences — contracts match for shared endpoints.</div>`;
};
