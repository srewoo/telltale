// Telltale — options page. Global prefs (chrome.storage.local) + per-origin
// management (via the background DB).
const send = (msg) => new Promise((res) => chrome.runtime.sendMessage(msg, (r) => res(chrome.runtime.lastError ? {} : r)));
const $ = (id) => document.getElementById(id);

const DEFAULTS = { ttTheme: "light", redactDefault: "shapes", notifyFloor: "high", pii: false };

(async () => {
  const keys = [...Object.keys(DEFAULTS), "ttPresence", "ttMinObs"];
  const s = { ...DEFAULTS, ...(await chrome.storage.local.get(keys)) };
  document.documentElement.dataset.theme = s.ttTheme;
  $("redactDefault").value = s.redactDefault;
  $("notifyFloor").value = s.notifyFloor;
  $("piiSw").classList.toggle("off", !s.pii);
  $("presence").value = Math.round((typeof s.ttPresence === "number" ? s.ttPresence : 0.9) * 100);
  $("minObs").value = typeof s.ttMinObs === "number" ? s.ttMinObs : 10;
  loadOrigins();
})();

$("presence").onchange = (e) => {
  const v = Math.min(100, Math.max(50, Number(e.target.value) || 90)) / 100;
  e.target.value = Math.round(v * 100);
  send({ type: "tt:setThresholds", presence: v });
};
$("minObs").onchange = (e) => {
  const v = Math.min(100, Math.max(3, Number(e.target.value) || 10));
  e.target.value = v;
  send({ type: "tt:setThresholds", minObs: v });
};
$("addBtn").onclick = async () => {
  const val = $("addOrigin").value.trim();
  if (!val) return;
  await send({ type: "tt:addOrigin", origin: val });
  $("addOrigin").value = "";
  loadOrigins();
};

$("theme").onclick = async () => {
  const t = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  await chrome.storage.local.set({ ttTheme: t });
};
$("redactDefault").onchange = (e) => chrome.storage.local.set({ redactDefault: e.target.value });
$("notifyFloor").onchange = (e) => chrome.storage.local.set({ notifyFloor: e.target.value });
$("piiSw").onclick = () => toggle("piiSw", "pii");
function toggle(swId, key) {
  const on = $(swId).classList.toggle("off") === false;
  chrome.storage.local.set({ [key]: on });
}

const ENVS = ["prod", "staging", "dev"];
async function loadOrigins() {
  const { origins } = await send({ type: "tt:listOrigins" });
  const list = $("originList"); list.innerHTML = "";
  // Populate the compare-environments selectors.
  const opts = (sel) => (origins || []).map((o) => `<option value="${o.origin}" ${sel === o.origin ? "selected" : ""}>${o.env} · ${o.origin.replace(/^https?:\/\//, "")}</option>`).join("");
  $("envA").innerHTML = opts((origins[0] || {}).origin);
  $("envB").innerHTML = opts((origins[1] || origins[0] || {}).origin);

  if (!origins || !origins.length) { list.innerHTML = `<div class="muted">No origins yet. Visit a site and enable capture from the popup.</div>`; return; }
  for (const o of origins) {
    const row = document.createElement("div"); row.className = "opt-row";
    const stateLbl = o.denied ? "blocked" : o.enabled ? "capturing" : "paused";
    const envOpts = ENVS.map((e) => `<option value="${e}" ${o.env === e ? "selected" : ""}>${e}</option>`).join("");
    row.innerHTML = `<div><div class="lbl mono" style="font-size:11.5px">${o.origin.replace(/^https?:\/\//, "")}</div>
      <div class="sub">${o.endpoints} endpoints · ${stateLbl} · ${o.redaction === "shapes" ? "shapes-only" : "values"}</div></div>
      <div style="display:flex;gap:7px;align-items:center">
        <select class="tinput env" style="width:auto;padding:4px 6px">${envOpts}</select>
        <button class="btn sm tog" ${o.denied ? "disabled" : ""}>${o.enabled ? "Pause" : "Resume"}</button>
        <button class="btn sm block">${o.denied ? "Unblock" : "Block"}</button>
        <button class="btn sm danger forget">Forget</button></div>`;
    row.querySelector(".env").onchange = (e) => send({ type: "tt:setEnv", origin: o.origin, env: e.target.value });
    row.querySelector(".tog").onclick = async () => { await send({ type: "tt:setEnabled", origin: o.origin, enabled: !o.enabled }); loadOrigins(); };
    row.querySelector(".block").onclick = async () => { await send({ type: "tt:setBlocked", origin: o.origin, blocked: !o.denied }); loadOrigins(); };
    row.querySelector(".forget").onclick = async () => { await send({ type: "tt:forget", origin: o.origin }); loadOrigins(); };
    list.appendChild(row);
  }
}

$("cmpBtn").onclick = async () => {
  const originA = $("envA").value, originB = $("envB").value;
  const res = $("envResult");
  if (!originA || !originB || originA === originB) { res.innerHTML = `<div class="muted">Pick two different origins.</div>`; return; }
  const d = await send({ type: "tt:envDiff", originA, originB });
  const rows = [];
  for (const m of d.matched || []) for (const x of m.divergences)
    rows.push(`<div class="opt-row"><div><div class="lbl mono" style="font-size:11.5px">${m.label} · ${x.path.replace(/^\$\.?/, "")}</div>
      <div class="sub">${x.kind.replace(/_/g, " ")}</div></div>
      <div class="mono" style="font-size:11.5px">${x.a} → ${x.b}</div></div>`);
  for (const o of d.onlyA || []) rows.push(`<div class="opt-row"><div class="lbl mono" style="font-size:11.5px">${o.label}</div><div class="sub">only in A</div></div>`);
  for (const o of d.onlyB || []) rows.push(`<div class="opt-row"><div class="lbl mono" style="font-size:11.5px">${o.label}</div><div class="sub">only in B</div></div>`);
  res.innerHTML = rows.length ? rows.join("") : `<div class="muted">No divergences — contracts match for shared endpoints.</div>`;
};
