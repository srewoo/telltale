// Telltale — side panel controller. Renders the tab-bound origin's learned
// contract, live drift feed, the diff hero, export, and the transparency view.
const tabId = Number(new URLSearchParams(location.search).get("tabId"));
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => {
  if (chrome.runtime.lastError) return res({ error: chrome.runtime.lastError.message });
  res(r);
}));
const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const ago = (ts) => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? "now" : m < 60 ? m + "m" : Math.round(m / 60) + "h"; };

const GLYPH = { high: "▲", medium: "◆", low: "•" };
const CHG = { field_disappeared: "−", type_changed: "~", first_null: "⌀", new_field: "+", new_enum_value: "◇", status_changed: "⚑" };
const SUMMARY = {
  field_disappeared: (e) => `field removed · ${leaf(e.path)}`,
  type_changed: (e) => `type changed · ${leaf(e.path)}  ${e.before} → ${e.after}`,
  first_null: (e) => `first null · ${leaf(e.path)}`,
  new_field: (e) => `new field · ${leaf(e.path)}`,
  new_enum_value: (e) => `new enum value · ${leaf(e.path)} = ${e.after}`,
  status_changed: (e) => `status changed · ${e.before} → ${e.after}`,
};
const leaf = (p) => String(p).split(".").slice(-1)[0];

// F9 — render a drift as Markdown for pasting into Slack / a PR.
function shareMarkdown(d) {
  const sev = d.severity[0].toUpperCase() + d.severity.slice(1);
  const when = new Date(d.ts).toISOString().replace("T", " ").slice(0, 16);
  const ctx = [d.confidence ? `confidence ${d.confidence}%` : null, d.seen ? `seen ${d.seen}×` : null, when]
    .filter(Boolean).join(" · ");
  return [
    `**API drift — ${sev}** · \`${d.label}\``,
    `\`${String(d.path).replace(/^\$\.?/, "")}\`: ${d.before} → ${d.after}  _(${d.type.replace(/_/g, " ")})_`,
    ctx,
    `— detected by Telltale on ${state?.origin || ""}`,
  ].join("\n");
}
async function shareDrift(d) {
  try { await navigator.clipboard.writeText(shareMarkdown(d)); toast("Drift copied as Markdown — paste into Slack/PR"); }
  catch { toast("Couldn't copy to clipboard"); }
}

let state = null, lastNoise = null, driftFilter = "all";

// ---------- theme ----------
(async () => {
  const { ttTheme } = await chrome.storage.local.get("ttTheme");
  document.documentElement.dataset.theme = ttTheme || "light";
})();
$("theme").onclick = async () => {
  const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  await chrome.storage.local.set({ ttTheme: t });
};
$("opts").onclick = () => chrome.runtime.openOptionsPage();

// ---------- tabs ----------
document.querySelectorAll(".tab").forEach((t) => t.onclick = () => showView(t.dataset.view));
function showView(v) {
  document.querySelectorAll(".view").forEach((x) => x.classList.remove("active"));
  $("view-" + v)?.classList.add("active");
  const tabFor = { drift: "drift", endpoints: "endpoints", stores: "stores", diff: "drift", export: "endpoints" };
  document.querySelectorAll(".tab").forEach((t) => t.setAttribute("aria-selected", t.dataset.view === tabFor[v]));
}

// ---------- data ----------
async function refresh() {
  state = await send({ type: "tt:panelData", tabId });
  render();
}
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.type === "tt:update" && state && m.origin === state.origin) refresh();
});

function render() {
  if (!state || !state.origin) { renderNoOrigin(); return; }
  $("originName").textContent = state.origin.replace(/^https?:\/\//, "");
  $("origin").classList.toggle("off", !state.policy.enabled);
  $("pause").textContent = state.policy.enabled ? "⏸" : "▶";
  $("pause").title = state.policy.enabled ? "Pause capture on this tab" : "Resume capture";

  if (!state.policy.enabled && state.endpoints.length === 0) { showView("empty"); }
  renderEndpoints();
  renderDrift();
  renderStores();
  renderFooter();

  // badge + storage banner
  const open = state.drifts.filter((d) => !d.acknowledged).length;
  $("driftBadge").hidden = open === 0;
  $("driftBadge").textContent = open;
  $("bnEvict").classList.toggle("show", state.stats.persisted === false && state.endpoints.length > 0);
}

function renderNoOrigin() {
  $("originName").textContent = "—";
  showView("empty");
  $("watchBtn").textContent = "● Open a website to begin";
}

// ---------- endpoints / cold-start ----------
function renderEndpoints() {
  const v = $("view-endpoints"); v.innerHTML = "";
  $("epCount").textContent = state.endpoints.length;
  const ready = state.endpoints.filter((e) => e.status === "ready").length;
  const building = state.endpoints.filter((e) => e.status === "building").length;
  const rare = state.endpoints.filter((e) => e.status === "rare").length;

  if (!state.policy.enabled) {
    v.appendChild(el("div", "note", `Capture is paused on this tab. <button class="btn sm" id="resumeBtn">Resume</button>`));
    v.querySelector("#resumeBtn").onclick = () => setEnabled(true);
  }
  const learn = el("div", "learn");
  learn.appendChild(el("h2", null, state.endpoints.length ? "Learning this app's API…" : "Watching — waiting for traffic"));
  if (state.endpoints.length) {
    const pct = Math.round((ready / state.endpoints.length) * 100);
    learn.appendChild(el("div", null, `${ready} of ${state.endpoints.length} endpoints confident`));
    const bar = el("div", "bar"); bar.appendChild(Object.assign(el("i"), { style: `width:${pct}%` })); learn.appendChild(bar);
    learn.appendChild(el("div", "note",
      `${building} building confidence (need ~10 samples)${rare ? ` · ⓘ ${rare} seen too rarely to monitor` : ""}`));
  } else {
    learn.appendChild(el("div", "note", "Browse the app normally — endpoints appear here as responses arrive."));
  }
  v.appendChild(learn);

  for (const e of state.endpoints) {
    const row = el("div", "ep-row");
    row.style.opacity = e.status === "rare" ? ".6" : "1";
    const meth = e.kind === "graphql" ? "GQL" : (e.method || "");
    row.innerHTML = `<span class="meth">${esc(meth)}</span>
      <span class="path">${esc(e.kind === "graphql" ? e.label : e.path)}</span>
      <span class="pct">${e.status === "rare" ? "rare" : e.confidence + "%"}</span>
      <span class="minibar"><i style="width:${e.confidence}%"></i></span>`;
    row.onclick = () => openExport(e);
    v.appendChild(row);
  }

  if (state.endpoints.length) {
    const cta = el("div"); cta.style.marginTop = "16px";
    cta.innerHTML = `<div class="note" style="margin-bottom:8px">↳ Want types now, before any drift?</div>`;
    const b = el("button", "btn primary", "⤓ Export a type"); b.onclick = () => openExport(state.endpoints[0]); cta.appendChild(b);
    v.appendChild(cta);
  }

  // Deep capture (Tier-2) status / nudge.
  if (state.policy.tier2) {
    const ok = state.tier2Attached;
    const row = el("div", "note");
    row.style.marginTop = "14px";
    row.style.color = ok ? "var(--lo-fg)" : "var(--md-fg)";
    row.innerHTML = ok
      ? "● Deep capture active — service workers, SSE & streaming covered."
      : "⚠ Deep capture enabled but not attached (is DevTools open on this tab?).";
    v.appendChild(row);
  } else {
    const uc = state.stats.uncaptured || 0;
    const warn = el("div", "cap-warn");
    warn.innerHTML = uc > 0
      ? `⚠ ${uc} request${uc === 1 ? "" : "s"} not captured (service workers, SSE, streaming) — enable Deep Capture ▸`
      : "⚠ Some requests (service workers, SSE, streaming) need Deep Capture ▸";
    warn.onclick = enableTier2;
    v.appendChild(warn);
  }
}

async function enableTier2() {
  if (!state?.origin) return;
  // "debugger" is a required permission (Chrome forbids it as optional).
  if (!state.policy.enabled) await send({ type: "tt:setEnabled", origin: state.origin, enabled: true });
  await send({ type: "tt:setTier2", origin: state.origin, enabled: true });
  toast("Deep capture enabled — Chrome shows a debugging banner.");
  refresh();
}

// ---------- drift feed ----------
function renderDrift() {
  const v = $("view-drift"); v.innerHTML = "";
  const open = state.drifts.filter((d) => !d.acknowledged);
  if (open.length === 0) {
    v.appendChild(el("div", "empty", `<div class="mark">◷</div><h2>No drift — all quiet</h2>
      <p>Telltale stays silent until a real contract change lands. ${state.endpoints.length} endpoints watched.</p>`));
    return;
  }
  const head = el("div"); head.style.display = "flex"; head.style.justifyContent = "space-between"; head.style.alignItems = "center";
  head.innerHTML = `<div class="grp" style="margin:0">Open drift</div>`;
  const ack = el("button", "btn sm", "Clear all"); ack.onclick = acknowledgeAll; head.appendChild(ack);
  v.appendChild(head);

  // Priority filter — segment by severity so a long feed can be triaged.
  const counts = { high: 0, medium: 0, low: 0 };
  open.forEach((d) => { counts[d.severity] = (counts[d.severity] || 0) + 1; });
  const seg = el("div", "seg"); seg.style.margin = "2px 0 10px";
  const segBtn = (key, label) => `<button data-sev="${key}" aria-selected="${driftFilter === key}">${label}</button>`;
  seg.innerHTML =
    segBtn("all", `All ${open.length}`) +
    segBtn("high", `▲ ${counts.high}`) +
    segBtn("medium", `◆ ${counts.medium}`) +
    segBtn("low", `• ${counts.low}`);
  seg.querySelectorAll("button").forEach((b) => b.onclick = () => { driftFilter = b.dataset.sev; renderDrift(); });
  v.appendChild(seg);

  const shown = driftFilter === "all" ? open : open.filter((d) => d.severity === driftFilter);
  if (shown.length === 0) {
    v.appendChild(el("div", "note", `No ${driftFilter}-severity drift. <button class="btn sm" id="clearFilter">Show all</button>`));
    v.querySelector("#clearFilter").onclick = () => { driftFilter = "all"; renderDrift(); };
    return;
  }

  for (const d of shown) {
    const card = el("div", `drift sev-${d.severity}`);
    const sevG = GLYPH[d.severity] || "•";
    const chg = CHG[d.type] || "·";
    card.innerHTML = `
      <div class="top"><span class="glyph ${d.severity}">${sevG}</span>
        <span class="ep">${esc(d.label)}</span><span class="time">${ago(d.ts)}</span><span class="chev">▸</span></div>
      <div class="summary"><span class="chg">${chg}</span> ${esc((SUMMARY[d.type] || ((e) => e.type))(d))}</div>
      <div class="ctx"><span>${d.confidence ? "conf " + d.confidence + "% · " : ""}seen ${d.seen}×</span>
        <span class="acts"><button class="btn sm share">↗</button><button class="btn sm noise">✓ noise</button></span></div>`;
    card.querySelector(".noise").onclick = (ev) => { ev.stopPropagation(); markNoise(d, card); };
    card.querySelector(".share").onclick = (ev) => { ev.stopPropagation(); shareDrift(d); };
    card.onclick = () => openDiff(d);
    v.appendChild(card);
  }
}

// ---------- diff hero ----------
function openDiff(d) {
  const v = $("view-diff"); v.innerHTML = "";
  const segs = String(d.path).replace(/^\$\.?/, "").split(".").filter(Boolean);
  const leafName = segs.pop() || "$";
  const crumb = segs.length ? segs.map((s) => esc(s)).join(" ▸ ") + " ▸ " : "";
  const wasLines = renderLeaf(leafName, d.before, classFor(d, "before"));
  const nowLines = renderLeaf(leafName, d.after, classFor(d, "now"));
  v.innerHTML = `
    <div class="diff-hdr"><button class="back">‹ Back</button>
      <span class="chip ${d.severity}">${GLYPH[d.severity]} ${d.severity}</span>
      <span class="mono" style="font-size:12px">${esc(d.label)}</span>
      <span style="margin-left:auto;font-size:11.5px;color:var(--text-muted)">${ago(d.ts)}</span></div>
    <div class="crumb">path: ${crumb}<b>${esc(leafName)}</b></div>
    <div class="wasnow"><div class="wn-h">WAS · seen ${d.seen || 0}×</div><div class="wn-h">NOW · ${ago(d.ts)}</div></div>
    <div class="wasnow">
      <div class="code">${wasLines}</div><div class="code">${nowLines}</div></div>
    <div class="legend"><span><b style="color:var(--d-rem)">−</b> removed</span>
      <span><b style="color:var(--d-type)">~</b> type</span>
      <span><b style="color:var(--d-null)">⌀</b> nullable</span>
      <span><b style="color:var(--d-add)">+</b> new</span></div>
    <div class="diff-acts">
      <button class="btn" id="dNoise">✓ Mark as noise</button>
      <button class="btn" id="dShare">↗ Share</button>
      <button class="btn" id="dVol">⊘ Always ignore this field</button>
      <button class="btn" id="dExport">⤓ Export type</button></div>`;
  v.querySelector(".back").onclick = () => showView("drift");
  v.querySelector("#dShare").onclick = () => shareDrift(d);
  v.querySelector("#dNoise").onclick = () => { markNoise(d, null); showView("drift"); };
  v.querySelector("#dVol").onclick = async () => {
    // Manual volatile override (6.5): mark this field volatile so it never drifts.
    await send({ type: "tt:setVolatile", signatureId: d.signatureId, path: d.path, mode: "volatile" });
    await send({ type: "tt:markNoise", origin: state.origin, signatureId: d.signatureId, eventKey: `${d.type}|${d.path}`, driftId: d.id });
    toast("Field marked volatile — won't be diffed.");
    showView("drift"); refresh();
  };
  v.querySelector("#dExport").onclick = () => { const ep = state.endpoints.find((e) => e.id === d.signatureId); if (ep) openExport(ep); };
  showView("diff");
}
function classFor(d, side) {
  if (d.type === "field_disappeared") return side === "before" ? "dim" : "rem";
  if (d.type === "type_changed") return "type";
  if (d.type === "first_null") return side === "now" ? "nul" : "dim";
  if (d.type === "new_field") return side === "now" ? "add" : "dim";
  return "dim";
}
function renderLeaf(name, val, cls) {
  const glyph = { rem: "−", add: "+", type: "~", nul: "⌀", dim: " " }[cls] || " ";
  if (val === "(absent)") return `<span class="ln dim"> </span>`;
  return `<span class="ln dim">{</span><span class="ln dim">  ⋯ unchanged ⋯</span><span class="ln ${cls}">${glyph} ${esc(name)}: ${esc(val)}</span><span class="ln dim">}</span>`;
}

// ---------- export ----------
let exportSig = null, exportFmt = "ts";
async function openExport(ep) {
  exportSig = ep; exportFmt = "ts";
  const v = $("view-export");
  v.innerHTML = `
    <div class="diff-hdr"><button class="back">‹</button>
      <span style="font-weight:500">Export — <span class="mono" style="font-size:12px">${esc(ep.label)}</span></span></div>
    <div class="seg" id="fmtseg">
      <button data-f="ts" aria-selected="true">TypeScript</button>
      <button data-f="zod">Zod</button>
      <button data-f="json">JSON</button>
      <button data-f="oas">OpenAPI</button></div>
    <div class="validated">✓ validated against ${ep.observations} samples</div>
    <div class="code" id="exportcode">…</div>
    <div class="diff-acts" style="margin-top:12px">
      <button class="btn primary" id="copyBtn">⧉ Copy</button>
      <button class="btn" id="dlBtn">⤓ Download</button>
      <button class="btn" id="tlBtn">🕑 Timeline</button></div>
    <div class="note" style="margin-top:14px">Sensitivity for this endpoint
      <span style="display:inline-flex;gap:8px;margin-left:6px;align-items:center">
        presence <input id="sPres" type="number" min="50" max="100" step="1" value="90" style="width:54px;text-align:center" class="mono">%
        min obs <input id="sMin" type="number" min="3" max="100" step="1" value="10" style="width:48px;text-align:center" class="mono">
        <button class="btn sm" id="sApply">Apply</button></span></div>`;
  v.querySelector(".back").onclick = () => showView("endpoints");
  v.querySelectorAll("#fmtseg button").forEach((b) => b.onclick = () => loadExport(b.dataset.f, b));
  v.querySelector("#copyBtn").onclick = () => navigator.clipboard.writeText($("exportcode").textContent).then(() => toast("Copied to clipboard"));
  v.querySelector("#dlBtn").onclick = downloadExport;
  v.querySelector("#tlBtn").onclick = () => openTimeline(ep);
  v.querySelector("#sApply").onclick = async () => {
    const presence = Math.min(100, Math.max(50, Number(v.querySelector("#sPres").value) || 90)) / 100;
    const minObs = Math.min(100, Math.max(3, Number(v.querySelector("#sMin").value) || 10));
    await send({ type: "tt:setSigThresholds", signatureId: ep.id, presence, minObs });
    toast("Sensitivity updated for this endpoint"); refresh();
  };
  showView("export");
  loadExport("ts", v.querySelector('[data-f="ts"]'));
}
async function loadExport(fmt, btn) {
  exportFmt = fmt;
  document.querySelectorAll("#fmtseg button").forEach((b) => b.setAttribute("aria-selected", b === btn));
  const r = await send({ type: "tt:export", signatureId: exportSig.id, format: fmt });
  $("exportcode").textContent = (r && r.code) || "// nothing to export";
}
function downloadExport() {
  const ext = { ts: "ts", zod: "ts", json: "json", oas: "json" }[exportFmt];
  const blob = new Blob([$("exportcode").textContent], { type: "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${exportSig.label.replace(/[^A-Za-z0-9]/g, "_")}.${ext}`;
  a.click(); URL.revokeObjectURL(a.href);
}

// ---------- timeline (F11) ----------
const TL_GLYPH = { learned: "◉", field_added: "+", drift: "▲" };
async function openTimeline(ep) {
  const v = $("view-diff");
  const r = await send({ type: "tt:timeline", signatureId: ep.id });
  const items = (r.events || []).map((e) => {
    const g = e.kind === "drift" ? (GLYPH[e.severity] || "▲") : (TL_GLYPH[e.kind] || "·");
    const cls = e.kind === "drift" ? (e.severity || "") : e.kind === "field_added" ? "add" : "";
    const color = cls === "add" ? "var(--d-add)" : "";
    return `<div class="ep-row" style="cursor:default">
      <span class="glyph ${cls}" style="color:${color || "var(--text-2)"}">${g}</span>
      <span class="path" style="font-family:'Inter Tight'">${esc(e.text)}</span>
      <span class="pct" style="min-width:auto">${new Date(e.ts).toLocaleString()}</span></div>`;
  }).join("");
  v.innerHTML = `<div class="diff-hdr"><button class="back">‹</button>
      <span style="font-weight:500">Timeline — <span class="mono" style="font-size:12px">${esc(ep.label)}</span></span></div>
    ${items || '<div class="note">No history yet.</div>'}`;
  v.querySelector(".back").onclick = () => openExport(ep);
  showView("diff");
}

// ---------- stores (transparency) ----------
function renderStores() {
  const v = $("view-stores"); v.innerHTML = "";
  const s = state.stats;
  const usedMB = s.quota?.usage ? (s.quota.usage / 1048576).toFixed(1) + " MB" : "—";
  v.innerHTML = `
    <h2 style="font-size:15px;font-weight:500;margin-bottom:8px">What Telltale stores</h2>
    <div class="note" style="margin-bottom:12px">Everything below is on this device only. No network egress.</div>`;
  const rows = [
    ["Redaction mode", state.policy.redaction === "shapes" ? "shapes-only" : "values", "ok"],
    ["Stored values", state.policy.redaction === "shapes" ? "none" : "captured", state.policy.redaction === "shapes" ? "ok" : ""],
    ["Endpoints learned", String(s.endpoints), ""],
    ["Samples observed", String(s.samples), ""],
    ["Drift events", String(state.drifts.length), ""],
    ["Storage used", usedMB, ""],
    ["Persistent storage", s.persisted ? "granted ✓" : "not granted", s.persisted ? "ok" : "warn"],
  ];
  for (const [k, val, flag] of rows) {
    const r = el("div", "ep-row"); r.style.cursor = "default";
    const color = flag === "ok" ? "var(--lo-fg)" : flag === "warn" ? "var(--md-fg)" : "var(--text-muted)";
    r.innerHTML = `<span class="path" style="font-family:'Inter Tight'">${k}</span><span class="pct" style="min-width:auto;color:${color}">${val}</span>`;
    v.appendChild(r);
  }
  const acts = el("div"); acts.style.cssText = "margin-top:14px;display:flex;gap:8px;flex-wrap:wrap";
  const oas = el("button", "btn", "⤓ All as OpenAPI"); oas.onclick = () => bulkExport("oas");
  const tsm = el("button", "btn", "⤓ All as TS module"); tsm.onclick = () => bulkExport("ts");
  const exp = el("button", "btn", "⤓ Backup JSON"); exp.onclick = exportBackup;
  const forget = el("button", "btn danger", "Forget this origin"); forget.onclick = forgetOrigin;
  acts.append(oas, tsm, exp, forget); v.appendChild(acts);
}

function renderFooter() {
  const s = state.stats;
  const f = $("footer");
  f.innerHTML = `<span>${s.endpoints} endpoints</span><span class="sep">·</span>
    <span>${s.samples} samples</span>
    <span style="flex:1"></span>
    <a class="flink" id="helpLink" role="button" tabindex="0">Help</a><span class="sep">·</span>
    <a class="flink" id="privacyLink" role="button" tabindex="0">Privacy</a>`;
  f.querySelector("#helpLink").onclick = () => openDoc("help.html");
  f.querySelector("#privacyLink").onclick = () => openDoc("privacy.html");
}
function openDoc(page) {
  chrome.tabs.create({ url: chrome.runtime.getURL("ui/" + page) });
}

// ---------- actions ----------
async function setEnabled(on) { await send({ type: "tt:setEnabled", origin: state.origin, enabled: on }); refresh(); }
$("pause").onclick = () => setEnabled(!state.policy.enabled);
$("watchBtn").onclick = () => state?.origin && setEnabled(true);
$("persistBtn") && ($("persistBtn").onclick = async () => {
  // Must run from a user gesture. The side panel shares the extension's storage
  // origin with the worker, so persisting here covers the IndexedDB.
  let granted = false;
  try { granted = await navigator.storage.persist(); } catch {}
  toast(granted ? "Persistent storage enabled ✓" : "Browser declined — export a backup to be safe.");
  refresh();
});
$("backupBtn") && ($("backupBtn").onclick = () => exportBackup());

async function markNoise(d, card) {
  const eventKey = `${d.type}|${d.path}`;
  await send({ type: "tt:markNoise", origin: state.origin, signatureId: d.signatureId, eventKey, driftId: d.id });
  lastNoise = { d, eventKey };
  if (card) card.style.display = "none";
  toast("⊘ Marked as noise — won't alert again.", true);
  refresh();
}
$("toastUndo").onclick = async () => {
  if (lastNoise) { await send({ type: "tt:unmarkNoise", origin: state.origin, signatureId: lastNoise.d.signatureId, eventKey: lastNoise.eventKey }); lastNoise = null; refresh(); }
  $("toast").classList.remove("show");
};
async function acknowledgeAll() { await send({ type: "tt:acknowledge", origin: state.origin }); refresh(); }
async function forgetOrigin() { await send({ type: "tt:forget", origin: state.origin }); refresh(); showView("endpoints"); }
async function bulkExport(format) {
  const r = await send({ type: "tt:exportBulk", origin: state.origin, format });
  const ext = format === "ts" ? "ts" : "json";
  const blob = new Blob([(r && r.code) || ""], { type: "text/plain" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = `telltale-${state.origin.replace(/[^a-z0-9]/gi, "_")}.${ext === "ts" ? "module.ts" : "openapi.json"}`;
  a.click(); URL.revokeObjectURL(a.href);
  toast(`Exported ${state.endpoints.length} endpoints`);
}
async function exportBackup() {
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob);
  a.download = `telltale-${state.origin.replace(/[^a-z0-9]/gi, "_")}.json`; a.click(); URL.revokeObjectURL(a.href);
}

let toastTimer;
function toast(msg, undo) {
  $("toastMsg").textContent = msg;
  $("toastUndo").style.display = undo ? "" : "none";
  $("toast").classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $("toast").classList.remove("show"), 5000);
}

refresh();
