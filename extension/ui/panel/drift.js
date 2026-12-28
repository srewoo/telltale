// Telltale — Drift feed and the before/after view of one finding.
import { $, el, esc, ago, send, trimPath } from "../common.js";
import { app, refresh, showView, toast } from "./app.js";
import { openExport } from "./export.js";

export const GLYPH = { high: "▲", medium: "◆", low: "•" };
const leaf = (p) => String(p).split(".").at(-1);
const change = (e) => `${e.before} → ${e.after}`;
const KINDS = {
  field_disappeared: ["−", (e) => `${e.after === "(absent)" ? "field removed" : "field missing in some items"} · ${leaf(e.path)}`],
  type_changed: ["~", (e) => `type changed · ${leaf(e.path)}  ${change(e)}`],
  first_null: ["⌀", (e) => `first null · ${leaf(e.path)}`],
  new_field: ["+", (e) => `new field · ${leaf(e.path)}`],
  new_enum_value: ["◇", (e) => `new enum value · ${leaf(e.path)} = ${e.after}`],
  value_range: ["↕", (e) => `unusual value · ${leaf(e.path)}  ${change(e)}`],
  status_changed: ["⚑", (e) => `status changed · ${change(e)}`],
  error_rate: ["⚑", (e) => `error rate up · ${change(e)}`],
  latency_spike: ["◔", (e) => `slower · ${change(e)}`],
  content_type_changed: ["≠", (e) => `no longer JSON · ${change(e)}`],
  header_changed: ["≠", (e) => `header changed · ${e.path.replace("$headers.", "")}  ${change(e)}`],
  deprecated: ["⚑", (e) => `deprecation announced · ${e.after}`],
};
const glyphOf = (d) => KINDS[d.type]?.[0] || "·";
const summaryOf = (d) => KINDS[d.type]?.[1](d) ?? d.type.replace(/_/g, " ");
// Findings about the exchange rather than a body field can't be marked volatile.
const isField = (d) => !/^\$(latency|status|headers)/.test(d.path) && d.type !== "status_changed";

let severity = "all";

// F9 — a drift as Markdown for pasting into Slack / a PR.
function toMarkdown(d) {
  const facts = [d.confidence ? `confidence ${d.confidence}%` : null, d.seen ? `seen ${d.seen}×` : null,
    new Date(d.ts).toISOString().replace("T", " ").slice(0, 16)].filter(Boolean).join(" · ");
  return [
    `**API drift — ${d.severity[0].toUpperCase()}${d.severity.slice(1)}** · \`${d.label}\``,
    `\`${trimPath(d.path)}\`: ${change(d)}  _(${d.type.replace(/_/g, " ")})_`,
    facts, `— detected by Telltale on ${app.data?.origin || ""}`,
  ].join("\n");
}
async function share(d) {
  try { await navigator.clipboard.writeText(toMarkdown(d)); toast("Drift copied as Markdown — paste into Slack/PR"); }
  catch { toast("Couldn't copy to clipboard"); }
}

async function markNoise(d) {
  const key = { origin: app.data.origin, signatureId: d.signatureId, eventKey: `${d.type}|${d.path}`, driftId: d.id };
  await send({ type: "tt:markNoise", ...key });
  toast("Marked as noise — won't alert again.", async () => { await send({ type: "tt:unmarkNoise", ...key }); await refresh(); });
  await refresh();
}

export function renderDrift() {
  const view = $("view-drift");
  const open = app.data.drifts.filter((d) => !d.acknowledged);
  view.innerHTML = "";
  if (!open.length) {
    view.append(el("div", "empty", `<div class="mark" aria-hidden="true">◷</div><h2>No drift — all quiet</h2>
      <p>Telltale stays silent until a real contract change lands. ${app.data.endpoints.length} endpoints watched.</p>`));
    return;
  }
  const head = el("div", "row-between", `<div class="grp">Open drift</div>`);
  const clear = el("button", "btn sm", "Clear all");
  clear.onclick = async () => { await send({ type: "tt:acknowledge", origin: app.data.origin }); await refresh(); };
  head.append(clear);
  view.append(head, severityFilter(open));

  const shown = severity === "all" ? open : open.filter((d) => d.severity === severity);
  if (shown.length) { view.append(...shown.map(card)); return; }
  const note = el("div", "note", `No ${esc(severity)}-severity drift. <button type="button" class="btn sm" id="clearFilter">Show all</button>`);
  note.querySelector("#clearFilter").onclick = () => { severity = "all"; renderDrift(); };
  view.append(note);
}

function severityFilter(open) {
  const count = (s) => open.filter((d) => d.severity === s).length;
  const seg = el("div", "seg", ["all", "high", "medium", "low"].map((s) =>
    `<button type="button" data-sev="${s}" aria-pressed="${severity === s}" aria-selected="${severity === s}" title="${s === "all" ? "All severities" : `${s} severity`}">${
      s === "all" ? `All ${open.length}` : `${GLYPH[s]} ${count(s)}`}</button>`).join(""));
  seg.querySelectorAll("button").forEach((b) => { b.onclick = () => { severity = b.dataset.sev; renderDrift(); }; });
  return seg;
}

function card(d) {
  // Which contract was violated, and in which direction. "vs baseline" is the
  // load-bearing label: it means the API left an APPROVED contract, not merely
  // that it changed since we last looked.
  const chips = [
    d.vs === "baseline" ? `<span class="vs">vs ${d.baselineSource === "spec" ? "spec" : "baseline"}</span>` : "",
    d.side === "request" ? `<span class="vs">request</span>` : "",
    (d.count || 1) > 1 ? `<span class="vs">×${Number(d.count)}</span>` : "",
  ].join("");
  const c = el("div", `drift sev-${esc(d.severity)}`, `
    <button type="button" class="top"><span class="glyph ${esc(d.severity)}" title="${esc(d.severity)}">${GLYPH[d.severity] || "•"}</span>
      <span class="ep">${esc(d.label)}</span>${chips}<span class="time">${ago(d.ts)}</span><span class="chev" aria-hidden="true">▸</span></button>
    <div class="summary"><span class="chg" aria-hidden="true">${glyphOf(d)}</span> ${esc(summaryOf(d))}</div>
    <div class="ctx"><span>${d.confidence ? `conf ${Number(d.confidence)}% · ` : ""}seen ${Number(d.seen) || 0}×</span>
      <span class="acts"><button type="button" class="btn sm share" aria-label="Copy as Markdown" title="Copy as Markdown">↗</button><button type="button" class="btn sm noise">✓ noise</button></span></div>`);
  c.querySelector(".noise").onclick = (ev) => { ev.stopPropagation(); markNoise(d); };
  c.querySelector(".share").onclick = (ev) => { ev.stopPropagation(); share(d); };
  c.onclick = () => openDiff(d);
  return c;
}

// ---- before / after -----------------------------------------------------------
const LINE = { field_disappeared: ["dim", "rem"], type_changed: ["type", "type"], first_null: ["dim", "nul"], new_field: ["dim", "add"] };
const LINE_GLYPH = { rem: "−", add: "+", type: "~", nul: "⌀", dim: " " };

function line(name, val, cls) {
  if (val === "(absent)" && cls === "dim") return `<span class="ln dim"> </span>`;
  return `<span class="ln dim">{</span><span class="ln dim">  ⋯ unchanged ⋯</span><span class="ln ${cls}">${LINE_GLYPH[cls]} ${esc(name)}: ${esc(val)}</span><span class="ln dim">}</span>`;
}

export function openDiff(d) {
  const view = $("view-diff");
  const segs = trimPath(d.path).split(".").filter(Boolean);
  const name = segs.pop() || "$";
  const [was, now] = LINE[d.type] || ["dim", "dim"];
  view.innerHTML = `
    <div class="diff-hdr"><button type="button" class="back">‹ Back</button>
      <span class="chip ${esc(d.severity)}">${GLYPH[d.severity]} ${esc(d.severity)}</span>
      <span class="mono small">${esc(d.label)}</span><span class="time push">${ago(d.ts)}</span></div>
    <div class="crumb">path: ${segs.map((s) => `${esc(s)} ▸ `).join("")}<b>${esc(name)}</b></div>
    <div class="wasnow"><div class="wn-h">WAS · seen ${Number(d.seen) || 0}×</div><div class="wn-h">NOW · ${ago(d.ts)}</div></div>
    <div class="wasnow"><div class="code">${line(name, d.before, was)}</div><div class="code">${line(name, d.after, now)}</div></div>
    <div class="legend"><span><b style="color:var(--d-rem)">−</b> removed</span><span><b style="color:var(--d-type)">~</b> type</span>
      <span><b style="color:var(--d-null)">⌀</b> nullable</span><span><b style="color:var(--d-add)">+</b> new</span></div>
    <div class="diff-acts">
      <button type="button" class="btn" id="dNoise">✓ Mark as noise</button>
      <button type="button" class="btn" id="dShare">↗ Share</button>
      ${isField(d) ? `<button type="button" class="btn" id="dVol">⊘ Always ignore this field</button>` : ""}
      <button type="button" class="btn" id="dExport">⤓ Export type</button></div>`;
  view.querySelector(".back").onclick = () => showView("drift");
  view.querySelector("#dShare").onclick = () => share(d);
  view.querySelector("#dNoise").onclick = () => { markNoise(d); showView("drift"); };
  view.querySelector("#dVol")?.addEventListener("click", () => ignoreField(d));
  view.querySelector("#dExport").onclick = () => {
    const ep = app.data.endpoints.find((e) => e.id === d.signatureId);
    if (ep) openExport(ep);
  };
  showView("diff");
}

// Manual volatile override (6.5): this field never drifts again.
async function ignoreField(d) {
  await send({ type: "tt:setVolatile", signatureId: d.signatureId, path: d.path, mode: "volatile" });
  await send({ type: "tt:markNoise", origin: app.data.origin, signatureId: d.signatureId, eventKey: `${d.type}|${d.path}`, driftId: d.id });
  toast("Field marked volatile — won't be diffed.");
  showView("drift");
  await refresh();
}
