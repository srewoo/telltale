// Telltale — spec import and the conformance report (F15).
import { $, el, esc, ago, send, trimPath, plural } from "../common.js";
import { app, refresh, showView, toast } from "./app.js";
import { specToJSON } from "../spec-text.js";

export function specSection(spec) {
  const box = el("div", "section", `<h2 class="h">Compare against your spec</h2>
    <div class="note">${spec
      ? `Imported ${esc(spec.title || "OpenAPI document")} · ${Number(spec.endpoints)} declared endpoints · ${ago(spec.importedAt)} ago.`
      : "Import your OpenAPI 3.x or Swagger 2.0 file (JSON or YAML) to see where the published spec and real traffic disagree."}</div>`);
  const acts = el("div", "acts-row");
  const add = (label, onclick, cls = "") => { const b = el("button", `btn ${cls}`, label); b.onclick = onclick; acts.append(b); };
  add(spec ? "⤒ Re-import spec" : "⤒ Import OpenAPI spec", () => $("specFile").click());
  if (spec) {
    add("⇄ Conformance report", openReport, "primary");
    add("📌 Adopt spec as baselines", adopt);
    add("Remove spec", async () => { await send({ type: "tt:forgetSpec", origin: app.data.origin }); toast("Spec removed"); await refresh(); }, "danger");
  }
  box.append(acts);
  return box;
}

export function wireSpecPicker() {
  $("specFile").onchange = async (ev) => {
    const file = ev.target.files?.[0];
    if (!file || !app.data?.origin) return;
    let text;
    try { text = await specToJSON(await file.text()); }
    catch (e) { toast(e.message || "Couldn't read that file."); return; }
    finally { ev.target.value = ""; }        // picking the same file again must fire
    const r = await send({ type: "tt:importSpec", origin: app.data.origin, text });
    if (r?.error) { toast(r.error); return; }
    toast(`Imported ${r.endpoints} declared endpoints${r.warnings?.length ? ` · ${r.warnings.length} skipped` : ""}`);
    await refresh();
    await openReport();
  };
}

const section = (title, rows) => (rows.length ? `<div class="grp">${title}</div>${rows.join("")}` : "");
const line = (mark, label, note) => `<div class="ep-row static"><span class="meth">${mark}</span>
  <span class="path">${esc(label)}</span><span class="pct">${note}</span></div>`;
const divergence = (d) => `<div class="note"><span class="vs">${esc(d.kind.replace(/_/g, " "))}</span>
  <span class="mono">${esc(trimPath(d.path))}</span> — spec says <b>${esc(d.spec)}</b>, traffic says <b>${esc(d.observed)}</b></div>`;

function skippedNote(skipped = []) {
  const other = skipped.filter((s) => s.kind === "other-host").length, nonRest = skipped.length - other;
  return [
    nonRest ? `${plural(nonRest, "non-REST endpoint")} (GraphQL/WebSocket/gRPC) can't be described by an OpenAPI path item.` : "",
    other ? `${plural(other, "endpoint")} on other hosts left out: this spec doesn't describe them.` : "",
  ].filter(Boolean).map((t) => `<br>${t}`).join("");
}

export async function openReport() {
  const r = await send({ type: "tt:specReport", origin: app.data.origin });
  const view = $("view-spec");
  if (r?.error) { view.innerHTML = `<div class="note">${esc(r.error)}</div>`; showView("spec"); return; }
  const s = r.summary;
  const diverging = r.matched.filter((m) => m.divergences.length).map((m) => `<div class="ep-row static wrap"><span class="meth">≠</span>
    <span class="path">${esc(m.label)}${m.divergences.map(divergence).join("")}</span></div>`);
  const clean = !diverging.length && !r.onlyInTraffic.length && !r.onlyInSpec.length;
  view.innerHTML = `<div class="diff-hdr"><button type="button" class="back" aria-label="Back to stores">‹</button>
      <span class="ttl">Spec conformance — <span class="mono small">${esc(r.title || "OpenAPI")}</span></span></div>
    <div class="note">${s.conforming} conforming · ${s.diverging} diverging · ${s.undocumented} undocumented · ${s.unimplemented} never observed.${skippedNote(r.skipped)}</div>
    ${section("Spec and traffic disagree", diverging)}
    ${section("In traffic, not in the spec", r.onlyInTraffic.map((o) => line("+", o.label, "not in spec")))}
    ${section("In the spec, never observed", r.onlyInSpec.map((o) => line("−", o.label, "never observed")))}
    ${clean ? '<div class="note">✓ Traffic matches the published spec.</div>' : ""}`;
  view.querySelector(".back").onclick = () => showView("stores");
  showView("spec");
}

async function adopt() {
  const r = await send({ type: "tt:pinSpecBaselines", origin: app.data.origin });
  toast(r?.error || `Adopted the spec as the approved contract for ${plural(r.pinned, "endpoint")}.`);
  await refresh();
}
