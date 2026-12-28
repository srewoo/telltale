// Telltale — Endpoints view: what has been learned, searchable.
import { $, el, esc, plural } from "../common.js";
import { app, setEnabled, enableDeepCapture } from "./app.js";
import { openExport } from "./export.js";

const MAX_ROWS = 300;
const filter = { text: "", show: "all" };
const FILTERS = {
  all: ["All", () => true],
  ready: ["Ready", (e) => e.status === "ready"],
  learning: ["Still learning", (e) => e.status !== "ready"],
  pinned: ["Pinned", (e) => e.pinned],
  errors: ["Error responses", (e) => /^[45]/.test(e.statusClass || "")],
};

export function matching(endpoints, { text, show }) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return endpoints.filter(FILTERS[show][1])
    .filter((e) => { const hay = `${e.label} ${e.kind || ""} ${e.statusClass || ""}`.toLowerCase(); return words.every((w) => hay.includes(w)); });
}

export function renderEndpoints() {
  const { endpoints, policy } = app.data;
  const view = $("view-endpoints");
  // A refresh arrives with every batch of traffic; don't steal the cursor from
  // someone typing in the search box.
  const active = view.contains(document.activeElement) ? document.activeElement : null;
  const typing = active?.id === "epSearch" ? active.selectionStart : null;
  view.innerHTML = "";
  $("epCount").textContent = endpoints.length;

  if (!policy.enabled) {
    const note = el("div", "note", `Capture is paused on this site. <button type="button" class="btn sm" id="resumeBtn">Resume</button>`);
    note.querySelector("#resumeBtn").onclick = () => setEnabled(true);
    view.appendChild(note);
  }
  view.appendChild(progress(endpoints));
  if (endpoints.length) {
    const list = el("div");
    view.append(searchBar(() => renderList(list)), list, exportHint(endpoints));
    renderList(list);
  }
  view.append(...captureNotes());
  if (typing != null) { $("epSearch").focus(); $("epSearch").setSelectionRange(typing, typing); }
}

function progress(endpoints) {
  const count = (s) => endpoints.filter((e) => e.status === s).length;
  const box = el("div", "learn");
  if (!endpoints.length) {
    box.innerHTML = `<h2>Watching — waiting for traffic</h2>
      <div class="note">Browse the app normally — endpoints appear here as responses arrive.</div>`;
    return box;
  }
  const ready = count("ready"), building = count("building"), rare = count("rare");
  box.innerHTML = `<h2>Learning this app's API…</h2>
    <div>${ready} of ${plural(endpoints.length, "endpoint")} confident</div>
    <div class="bar"><i style="width:${Math.round((ready / endpoints.length) * 100)}%"></i></div>
    <div class="note">${building} building confidence (need ~10 samples)${rare ? ` · ${rare} seen too rarely to monitor` : ""}</div>`;
  return box;
}

function searchBar(onChange) {
  const bar = el("div", "ep-filter");
  bar.innerHTML = `
    <input type="search" id="epSearch" class="field" placeholder="Search path, method, kind or 4xx" aria-label="Search endpoints" autocomplete="off" spellcheck="false">
    <select id="epShow" class="field" aria-label="Filter endpoints">${Object.entries(FILTERS)
      .map(([k, [label]]) => `<option value="${k}">${label}</option>`).join("")}</select>`;
  const [text, show] = bar.children;
  text.value = filter.text; show.value = filter.show;
  text.oninput = () => { filter.text = text.value; onChange(); };
  show.onchange = () => { filter.show = show.value; onChange(); };
  return bar;
}

function renderList(list) {
  const found = matching(app.data.endpoints, filter);
  list.innerHTML = "";
  if (!found.length) {
    list.append(el("div", "note", "No endpoints match. "));
    const clear = el("button", "btn sm", "Clear search");
    clear.onclick = () => { Object.assign(filter, { text: "", show: "all" }); renderEndpoints(); };
    list.lastChild.append(clear);
    return;
  }
  list.append(...found.slice(0, MAX_ROWS).map(row));
  if (found.length > MAX_ROWS) list.append(el("div", "note", `Showing ${MAX_ROWS} of ${found.length}. Search to narrow the list.`));
}

function row(e) {
  const rest = e.kind === "rest" || !e.kind;
  // GraphQL/WebSocket/gRPC rows are already self-describing in their label.
  const name = rest ? `${e.host || ""}${e.path}${e.query ? `?${e.query}` : ""}` : e.label;
  const method = e.kind === "graphql" ? "GQL" : e.method || "";
  const tags = [
    e.statusClass && e.statusClass !== "2xx" ? `<span class="vs">${esc(e.statusClass)}</span>` : "",
    e.pinned ? `<span class="pin" title="Baseline pinned" aria-label="Baseline pinned">📌</span>` : "",
    e.hasRequestSchema ? `<span class="pin" title="Request body schema learned" aria-label="Request body schema learned">⇢</span>` : "",
  ].join("");
  const r = el("button", `ep-row${e.status === "rare" ? " rare" : ""}`, `<span class="meth">${esc(method)}</span>
    <span class="path" title="${esc(name)}">${esc(name)}${tags}</span>
    ${e.latency != null ? `<span class="pct" title="Typical response time">${e.latency} ms</span>` : ""}
    <span class="pct" title="Confidence">${e.status === "rare" ? "rare" : `${e.confidence}%`}</span>
    <span class="minibar" aria-hidden="true"><i style="width:${e.confidence}%"></i></span>`);
  r.onclick = () => openExport(e);
  return r;
}

function exportHint(endpoints) {
  const box = el("div", "hint", `<div class="note">Want types now, before any drift?</div>`);
  const b = el("button", "btn primary", "⤓ Export a type");
  b.onclick = () => openExport(endpoints[0]);
  box.append(b);
  return box;
}

function notice(text, onclick) {
  const n = el(onclick ? "button" : "div", "cap-warn", esc(text));
  if (onclick) n.onclick = onclick;
  return n;
}

function captureNotes() {
  const { policy, stats, capture, tier2Attached } = app.data;
  const notes = [];
  if (policy.tier2) {
    notes.push(tier2Attached
      ? el("div", "note cap-ok", "● Deep capture active — service workers, web workers, SSE and streaming covered.")
      : notice("⚠ Deep capture enabled but not attached (is DevTools open on this tab?)."));
  } else {
    const deep = capture?.deepCaptureAvailable;
    const missed = stats.uncaptured || 0;
    const what = "service and web workers, SSE, streaming";
    notes.push(notice(missed
      ? `⚠ ${plural(missed, "request")} not captured (${what}) — ${deep ? "enable Deep Capture ▸" : "covered by the Telltale Deep build"}`
      : `Some requests (${what}) need Deep Capture${deep ? " ▸" : " — available in the Telltale Deep build"}`,
    deep ? enableDeepCapture : null));
  }
  // An enabled origin with no live host grant captures nothing — say so loudly
  // rather than showing a healthy-looking "capturing" state.
  if (policy.enabled && capture && !capture.hostGranted) {
    notes.push(notice("⚠ Access to this site was revoked — grant it again to resume capture ▸", () => setEnabled(true)));
  }
  return notes;
}
