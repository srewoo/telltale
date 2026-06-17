// Telltale — toolbar popup. Glance ("anything broken?") + global controls.
// The side panel must be opened from a user gesture, so that happens here.
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(chrome.runtime.lastError ? {} : r)));
const $ = (id) => document.getElementById(id);

let tab, state;

(async () => {
  const { ttTheme } = await chrome.storage.local.get("ttTheme");
  document.documentElement.dataset.theme = ttTheme || "light";
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state = await send({ type: "tt:panelData", tabId: tab.id });
  render();
})();

$("theme").onclick = async () => {
  const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  await chrome.storage.local.set({ ttTheme: t });
};

function render() {
  if (!state || !state.origin) {
    $("originName").textContent = "no site";
    $("pulse").innerHTML = `<span style="color:var(--text-muted)">Open a website to begin</span>`;
    $("enableSw").classList.add("off");
    return;
  }
  $("originName").textContent = state.origin.replace(/^https?:\/\//, "");
  $("origin").classList.toggle("off", !state.policy.enabled);
  const open = state.drifts.filter((d) => !d.acknowledged);
  const c = { high: 0, medium: 0, low: 0 };
  open.forEach((d) => c[d.severity]++);
  $("pulse").innerHTML = open.length
    ? `<span class="s"><span class="glyph high">▲</span>${c.high} high</span>
       <span class="s"><span class="glyph medium">◆</span>${c.medium} med</span>
       <span class="s"><span class="glyph low">•</span>${c.low} new</span>`
    : `<span style="color:var(--lo-fg)">◷ All quiet — no drift</span>`;
  $("meta").textContent = `${state.stats.endpoints} endpoints · ${state.stats.samples} samples`;
  $("enableSw").classList.toggle("off", !state.policy.enabled);
  $("redactSw").classList.toggle("off", state.policy.redaction !== "shapes");
  $("tier2Sw").classList.toggle("off", !state.policy.tier2);
  $("tier2Note").style.display = state.policy.tier2 ? "block" : "none";
  $("pauseLbl").textContent = state.policy.enabled ? "Capturing on this tab" : "Paused on this tab";
}

$("openPanel").onclick = async () => {
  // sidePanel.open() must be called within THIS user gesture (not from the
  // background after a message round-trip, which loses the gesture).
  try {
    await chrome.sidePanel.setOptions({
      tabId: tab.id, path: `ui/sidepanel.html?tabId=${tab.id}`, enabled: true,
    });
    await chrome.sidePanel.open({ tabId: tab.id });
    window.close();
  } catch (e) {
    // Surface instead of failing silently.
    $("pulse").innerHTML = `<span style="color:var(--hi-fg)">Couldn't open panel: ${e.message}</span>`;
  }
};
$("enableSw").onclick = async () => {
  if (!state?.origin) return;
  await send({ type: "tt:setEnabled", origin: state.origin, enabled: !state.policy.enabled });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
};
$("redactSw").onclick = async () => {
  if (!state?.origin) return;
  const next = state.policy.redaction === "shapes" ? "values" : "shapes";
  await send({ type: "tt:setRedaction", origin: state.origin, redaction: next });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
};
$("tier2Sw").onclick = async () => {
  if (!state?.origin) return;
  const enabling = !state.policy.tier2;
  // "debugger" is a required permission (Chrome forbids it as optional), so it's
  // already granted; just flip the per-origin flag.
  await send({ type: "tt:setTier2", origin: state.origin, enabled: enabling });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
};
