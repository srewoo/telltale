// Telltale — one endpoint: export its type, pin it, tune it, see its history.
import { $, esc, send, download, trimPath, plural } from "../common.js";
import { app, refresh, showView, toast } from "./app.js";

const FORMATS = { ts: ["TypeScript", "ts"], zod: ["Zod", "ts"], json: ["JSON", "json"], oas: ["OpenAPI", "json"] };
const current = { ep: null, format: "ts", which: "response" };

const segment = (id, options, chosen) => `<div class="seg" id="${id}">${Object.entries(options)
  .map(([k, label]) => `<button type="button" data-k="${k}" aria-selected="${k === chosen}" aria-pressed="${k === chosen}">${label}</button>`).join("")}</div>`;

function wireSegment(root, onPick) {
  root?.querySelectorAll("button").forEach((b) => {
    b.onclick = () => {
      root.querySelectorAll("button").forEach((x) => { x.setAttribute("aria-selected", String(x === b)); x.setAttribute("aria-pressed", String(x === b)); });
      onPick(b.dataset.k);
    };
  });
}

export async function openExport(ep) {
  Object.assign(current, { ep, format: "ts", which: "response" });
  const view = $("view-export");
  const presence = Math.round((ep.thresholds?.presence ?? 0.9) * 100), minObs = ep.thresholds?.minObs ?? 10;
  view.innerHTML = `
    <div class="diff-hdr"><button type="button" class="back" aria-label="Back to endpoints">‹</button>
      <span class="ttl">Export — <span class="mono small">${esc(ep.label)}</span></span></div>
    ${ep.hasRequestSchema ? segment("sideseg", { response: "Response", request: "Request body" }, "response") : ""}
    ${segment("fmtseg", Object.fromEntries(Object.entries(FORMATS).map(([k, [label]]) => [k, label])), "ts")}
    <div class="inferred">Inferred from ${plural(ep.observations, "sample")}</div>
    <div class="code" id="exportcode">…</div>
    <div class="diff-acts">
      <button type="button" class="btn primary" id="copyBtn">⧉ Copy</button>
      <button type="button" class="btn" id="dlBtn">⤓ Download</button>
      <button type="button" class="btn" id="tlBtn">Timeline</button>
      <button type="button" class="btn" id="pinBtn">${ep.pinned ? "📌 Unpin baseline" : "📌 Pin as baseline"}</button>
      ${ep.pinned ? `<button type="button" class="btn" id="bdiffBtn">⇄ Baseline diff</button>` : ""}</div>
    <div class="note gap">${ep.pinned
      ? "This endpoint has an approved contract. Drift is measured against it, so a breaking deploy can't become the new normal."
      : "Pinning freezes today's contract as approved. The learned schema keeps updating; the baseline doesn't."}</div>
    <div class="note gap">Sensitivity for this endpoint
      <span class="tune"><label>presence <input id="sPres" type="number" min="50" max="100" value="${presence}" class="field mono">%</label>
        <label>min obs <input id="sMin" type="number" min="3" max="100" value="${minObs}" class="field mono"></label>
        <button type="button" class="btn sm" id="sApply">Apply</button></span></div>`;
  view.querySelector(".back").onclick = () => showView("endpoints");
  wireSegment($("fmtseg"), (k) => { current.format = k; loadCode(); });
  wireSegment($("sideseg"), (k) => { current.which = k; loadCode(); });
  $("pinBtn").onclick = () => togglePin(ep);
  if ($("bdiffBtn")) $("bdiffBtn").onclick = () => openBaselineDiff(ep);
  $("copyBtn").onclick = copyCode;
  $("dlBtn").onclick = () => download(`${ep.label.replace(/[^A-Za-z0-9]/g, "_")}.${FORMATS[current.format][1]}`, $("exportcode").textContent);
  $("tlBtn").onclick = () => openTimeline(ep);
  $("sApply").onclick = () => applySensitivity(ep);
  showView("export");
  await loadCode();
}

async function loadCode() {
  const { ep, format, which } = current;
  const r = await send({ type: "tt:export", signatureId: ep.id, format, which });
  // A slower reply for a format the user already left must not win.
  if (current.ep === ep && current.format === format && current.which === which) $("exportcode").textContent = r?.code || "// nothing to export";
}
async function copyCode() {
  try { await navigator.clipboard.writeText($("exportcode").textContent); toast("Copied to clipboard"); }
  catch { toast("Couldn't copy to clipboard"); }
}

async function applySensitivity(ep) {
  const clamp = (id, lo, hi, fallback) => Math.min(hi, Math.max(lo, Number($(id).value) || fallback));
  await send({ type: "tt:setSigThresholds", signatureId: ep.id, presence: clamp("sPres", 50, 100, 90) / 100, minObs: clamp("sMin", 3, 100, 10) });
  toast("Sensitivity updated for this endpoint");
  await refresh();
}

// ---- baselines (F14) ------------------------------------------------------------
async function togglePin(ep) {
  const r = await send({ type: ep.pinned ? "tt:unpinBaseline" : "tt:pinBaseline", signatureId: ep.id });
  if (r?.error) { toast(r.error); return; }
  toast(ep.pinned ? "Baseline removed — drift is measured against the learned schema again."
    : `Baseline pinned from ${plural(r.baseline.observations, "sample")}.`);
  await refresh();
  const fresh = app.data.endpoints.find((e) => e.id === ep.id);
  if (fresh) await openExport(fresh);
}

function openDetail(ep, title, html) {
  const view = $("view-diff");
  view.innerHTML = `<div class="diff-hdr"><button type="button" class="back" aria-label="Back to export">‹</button>
      <span class="ttl">${title} — <span class="mono small">${esc(ep.label)}</span></span></div>${html}`;
  view.querySelector(".back").onclick = () => openExport(ep);
  showView("diff");
}

async function openBaselineDiff(ep) {
  const r = await send({ type: "tt:baselineDiff", signatureId: ep.id });
  if (r?.error) { openDetail(ep, "Baseline diff", `<div class="note">${esc(r.error)}</div>`); return; }
  const rows = [
    ...r.divergences.map((d) => ({ ...d, mark: "⇠" })),
    ...(r.requestDivergences || []).map((d) => ({ ...d, mark: "⇢" })),
  ].map((d) => `<div class="ep-row static"><span class="meth">${d.mark}</span>
      <span class="path">${esc(trimPath(d.path))}<span class="vs">${esc(d.kind.replace(/_/g, " "))}</span></span>
      <span class="pct mono">${esc(d.baseline)} → ${esc(d.current)}</span></div>`).join("");
  openDetail(ep, "Baseline diff", `<div class="note">Approved ${r.source === "spec" ? "from imported spec" : `from ${r.observations} samples`} · ${esc(new Date(r.ts).toLocaleString())}.
      Left = approved contract, right = what traffic looks like now.</div>
    ${rows || '<div class="note">✓ The learned contract still matches the approved one.</div>'}`);
}

// ---- timeline (F11) ---------------------------------------------------------------
async function openTimeline(ep) {
  const r = await send({ type: "tt:timeline", signatureId: ep.id });
  const mark = { learned: ["◉", ""], field_added: ["+", "add"], drift: ["▲", ""] };
  const rows = (r?.events || []).map((e) => {
    const [glyph, cls] = mark[e.kind] || ["·", ""];
    return `<div class="ep-row static"><span class="glyph ${cls} ${esc(e.severity || "")}">${glyph}</span>
      <span class="path plain">${esc(e.text)}</span><span class="pct">${esc(new Date(e.ts).toLocaleString())}</span></div>`;
  }).join("");
  openDetail(ep, "Timeline", rows || '<div class="note">No history yet.</div>');
}
