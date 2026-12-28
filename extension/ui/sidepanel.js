// Telltale — side panel entry point: header, banners, footer and wiring. Each
// tab's content lives in ./panel.
import { $, initTheme } from "./common.js";
import { app, refresh, showView, toast, setEnabled, wireToast } from "./panel/app.js";
import { renderEndpoints } from "./panel/endpoints.js";
import { renderDrift } from "./panel/drift.js";
import { renderStores, exportBackup, makeBackup, restoreBackup } from "./panel/stores.js";
import { wireSpecPicker } from "./panel/spec.js";

app.render = () => {
  const { data } = app;
  if (!data?.origin) {
    $("originName").textContent = "—";
    $("watchBtn").textContent = "● Open a website to begin";
    showView("empty");
    return;
  }
  const { enabled } = data.policy;
  $("originName").textContent = data.origin.replace(/^https?:\/\//, "");
  $("origin").classList.toggle("off", !enabled);
  $("pause").textContent = enabled ? "⏸" : "▶";
  $("pause").title = enabled ? "Pause capture on this site" : "Resume capture";
  $("pause").setAttribute("aria-label", $("pause").title);

  if (!enabled && !data.endpoints.length) showView("empty");
  else if ($("view-empty").classList.contains("active")) showView("endpoints");
  renderEndpoints();
  renderDrift();
  renderStores();
  renderBanners(data);
  $("footStats").textContent = `${data.stats.endpoints} endpoints · ${data.stats.samples} samples`;
};

// Eviction outranks a quota warning (§12): one already happened, the other is a
// forecast.
function renderBanners({ drifts, stats, endpoints }) {
  const open = drifts.filter((d) => !d.acknowledged).length;
  $("driftBadge").hidden = open === 0;
  $("driftBadge").textContent = open;
  const lost = stats.eviction?.lost === true;
  const level = stats.health?.level;
  $("bnEvict").classList.toggle("show", stats.persisted === false && endpoints.length > 0);
  $("bnLost").classList.toggle("show", lost);
  $("bnQuota").classList.toggle("show", !lost && (level === "warn" || level === "critical"));
  $("quotaTtl").textContent = level === "critical"
    ? `Storage is ${Math.round((stats.health.ratio || 0) * 100)}% full.` : "Storage is filling up.";
  $("restoreBtn").disabled = !stats.eviction?.hasBackup;
}

const openDoc = (page) => chrome.tabs.create({ url: chrome.runtime.getURL(`ui/${page}`) });

// Must run from a user gesture. The panel shares the extension's storage origin
// with the worker, so persisting here covers the IndexedDB.
async function persistStorage() {
  const granted = await navigator.storage.persist().catch(() => false);
  toast(granted ? "Persistent storage enabled ✓" : "Browser declined — export a backup to be safe.");
  await refresh();
}

initTheme($("theme"));
wireToast();
wireSpecPicker();
document.querySelectorAll(".tab").forEach((t) => { t.onclick = () => showView(t.dataset.view); });
$("opts").onclick = () => chrome.runtime.openOptionsPage();
$("pause").onclick = () => app.data?.origin && setEnabled(!app.data.policy.enabled);
$("watchBtn").onclick = () => app.data?.origin && setEnabled(true);
$("persistBtn").onclick = persistStorage;
$("backupBtn").onclick = exportBackup;
$("quotaBackupBtn").onclick = makeBackup;
$("restoreBtn").onclick = restoreBackup;
$("helpLink").onclick = () => openDoc("help.html");
$("privacyLink").onclick = () => openDoc("privacy.html");
chrome.runtime.onMessage.addListener((m) => { if (m?.type === "tt:update" && m.origin === app.data?.origin) refresh(); });

refresh();
