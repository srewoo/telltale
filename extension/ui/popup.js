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
  // An enabled origin whose host grant was revoked from chrome://extensions is
  // the one state that would otherwise look fine and capture nothing.
  if (state.policy.enabled && state.capture && !state.capture.hostGranted) {
    $("pauseLbl").textContent = "Site access needed";
    $("pulse").innerHTML = `<span style="color:var(--md-fg)">⚠ Access to this site was revoked — re-enable to grant it.</span>`;
  } else {
    $("pauseLbl").textContent = state.policy.enabled ? "Capturing on this tab" : "Paused on this tab";
  }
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
// Enabling an origin needs that origin's host permission, and Chrome only
// accepts a permission request inside a user gesture — so it happens HERE, in
// the click handler, not in the worker. Nothing is declared for `<all_urls>`
// any more, so this prompt is the only moment Telltale asks for site access.
async function grantHostAccess(origin) {
  try {
    const granted = await chrome.permissions.request({ origins: [`${origin}/*`] });
    if (granted) await send({ type: "tt:syncInjection" });
    return granted;
  } catch { return false; }
}

$("enableSw").onclick = async () => {
  if (!state?.origin) return;
  const turningOn = !state.policy.enabled;
  if (turningOn && !state.capture?.hostGranted) {
    const granted = await grantHostAccess(state.origin);
    if (!granted) {
      $("pulse").innerHTML = `<span style="color:var(--md-fg)">Site access declined — Telltale can't watch this site.</span>`;
      return;
    }
  }
  const r = await send({ type: "tt:setEnabled", origin: state.origin, enabled: turningOn });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
  // Content scripts register for future navigations only, and the interceptor
  // must run before the page's own bundles — so a reload is genuinely required
  // rather than a nicety. Offer it; don't discard the user's page state for them.
  if (r?.needsReload) showReload();
};

function showReload() {
  const bar = $("reload");
  if (!bar) return;
  bar.hidden = false;
  bar.querySelector("button").onclick = () => { chrome.tabs.reload(tab.id); window.close(); };
}
$("redactSw").onclick = async () => {
  if (!state?.origin) return;
  const next = state.policy.redaction === "shapes" ? "values" : "shapes";
  await send({ type: "tt:setRedaction", origin: state.origin, redaction: next });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
};
$("tier2Sw").onclick = async () => {
  if (!state?.origin) return;
  // Deep Capture lives only in the Telltale Deep build — Chrome forbids
  // `debugger` in optional_permissions, so it cannot be granted at runtime.
  if (!state.capture?.deepCaptureAvailable) {
    $("tier2Note").style.display = "block";
    $("tier2Note").textContent = "Deep Capture requires the separate “Telltale Deep” build, which carries Chrome's debugger permission.";
    return;
  }
  await send({ type: "tt:setTier2", origin: state.origin, enabled: !state.policy.tier2 });
  state = await send({ type: "tt:panelData", tabId: tab.id }); render();
};
