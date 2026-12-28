// Telltale — toolbar popup. Glance ("anything broken?") + global controls.
// The side panel must be opened from a user gesture, so that happens here.
import { $, esc, send, setSwitch, initTheme, grantHostAccess } from "./common.js";
import { openPanel } from "../src/lib/panel-host.js";

let tab, state;
const load = async () => { state = await send({ type: "tt:panelData", tabId: tab.id }); render(); };
const pulse = (html, color = "--text-muted") => { $("pulse").innerHTML = `<span style="color:var(${color})">${html}</span>`; };

function render() {
  const live = !!state?.origin;
  for (const id of ["enableSw", "redactSw", "tier2Sw", "openPanel"]) $(id).disabled = !live;
  if (!live) {
    $("originName").textContent = "no site";
    pulse("Open a website to begin");
    setSwitch($("enableSw"), false);
    return;
  }
  const { policy, capture, stats } = state;
  $("originName").textContent = state.origin.replace(/^https?:\/\//, "");
  $("origin").classList.toggle("off", !policy.enabled);
  renderPulse(state.drifts.filter((d) => !d.acknowledged));
  $("meta").textContent = `${stats.endpoints} endpoints · ${stats.samples} samples`;
  setSwitch($("enableSw"), policy.enabled);
  setSwitch($("redactSw"), policy.redaction === "shapes");
  setSwitch($("tier2Sw"), policy.tier2);
  $("tier2Note").style.display = policy.tier2 ? "block" : "none";
  $("pauseLbl").textContent = policy.enabled ? "Capturing on this site" : "Paused on this site";
  // An enabled origin whose host grant was revoked from chrome://extensions is
  // the one state that would otherwise look fine and capture nothing.
  if (policy.enabled && capture && !capture.hostGranted) {
    $("pauseLbl").textContent = "Site access needed";
    pulse("⚠ Access to this site was revoked — re-enable to grant it.", "--md-fg");
  }
}

function renderPulse(open) {
  if (!open.length) { pulse("◷ All quiet — no drift", "--lo-fg"); return; }
  const n = (s) => open.filter((d) => d.severity === s).length;
  $("pulse").innerHTML = [["high", "▲", "high"], ["medium", "◆", "med"], ["low", "•", "low"]]
    .map(([s, glyph, label]) => `<span class="s"><span class="glyph ${s}">${glyph}</span>${n(s)} ${label}</span>`).join("");
}

$("openPanel").onclick = async () => {
  try { await openPanel(tab.id); window.close(); }
  catch (e) { pulse(`Couldn't open panel: ${esc(e.message)}`, "--hi-fg"); }
};

$("enableSw").onclick = async () => {
  const { origin, policy, capture } = state;
  // Switched on but without access: the click means "fix it", not "turn off".
  const on = !policy.enabled || (capture && !capture.hostGranted);
  if (on && !capture?.hostGranted && !(await grantHostAccess(origin))) {
    pulse("Site access declined — Telltale can't watch this site.", "--md-fg");
    return;
  }
  const r = await send({ type: "tt:setEnabled", origin, enabled: on });
  await load();
  // Content scripts register for future navigations only, and the interceptor
  // must run before the page's own bundles, so a reload is required. Offer it;
  // don't discard the user's page state for them.
  if (r?.needsReload) {
    $("reload").hidden = false;
    $("reload").querySelector("button").onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
  }
};
$("redactSw").onclick = async () => {
  await send({ type: "tt:setRedaction", origin: state.origin, redaction: state.policy.redaction === "shapes" ? "values" : "shapes" });
  await load();
};
$("tier2Sw").onclick = async () => {
  // Chrome forbids `debugger` in optional_permissions, so it cannot be granted
  // at runtime.
  if (!state.capture?.deepCaptureAvailable) {
    $("tier2Note").style.display = "block";
    $("tier2Note").textContent = "Deep Capture requires the separate “Telltale Deep” build, which carries Chrome's debugger permission.";
    return;
  }
  await send({ type: "tt:setTier2", origin: state.origin, enabled: !state.policy.tier2 });
  await load();
};

(async () => {
  await initTheme($("theme"));
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await load();
})();
