// Telltale — handlers for watching, blocking and forgetting origins.
import * as db from "../lib/db.js";
import { inferEnv } from "../lib/signature.js";
import * as inject from "../lib/inject.js";
import * as backup from "../lib/backup.js";
import { getPolicy, updateOrigin, syncInjection, deepCaptureAvailable, originOf, hostOf } from "./policy.js";
import { panelData, captureState } from "./panel-data.js";
import { notifyContent, syncTier2 } from "./tabs.js";
import { preparePanel } from "../lib/panel-host.js";

const applyPolicy = async (origin) => { await notifyContent(origin); await syncInjection(); await syncTier2(); };

async function listOrigins() {
  const counts = {};
  for (const s of await db.all("signatures")) counts[s.origin] = (counts[s.origin] || 0) + 1;
  const keys = await inject.registeredKeys();
  const origins = await Promise.all((await db.all("origins")).map(async (o) => ({
    ...o, endpoints: counts[o.origin] || 0, env: o.env || inferEnv(o.origin),
    hostGranted: await inject.hasHostPermission(o.origin), registered: keys.has(inject.keyFor(o.origin)),
  })));
  return { origins, deepCaptureAvailable: deepCaptureAvailable() };
}

async function forget(origin) {
  await db.forgetOrigin(origin, hostOf(origin));
  // Deliberate deletion, not eviction — reset the tripwire so forgetting the
  // last origin doesn't raise a data-loss alarm.
  await backup.noteIntentionalClear(Date.now());
  await backup.dropOriginFromBackups(origin);
  await applyPolicy(origin);
  // Forgetting an origin means giving back its access, not just deleting the
  // rows. Pausing keeps the grant so resuming needs no new prompt.
  await inject.unregisterFor(origin);
  await inject.removeHostPermission(origin);
  return { ok: true };
}

export const originHandlers = {
  "tt:getPolicy": async (msg) => ({ policy: await getPolicy(msg.origin) }),
  "tt:panelData": (msg) => panelData(msg.tabId),
  "tt:captureState": (msg) => captureState(msg.origin),
  "tt:listOrigins": listOrigins,
  "tt:openPanel": async (msg) => {
    const t = await chrome.tabs.get(msg.tabId).catch(() => null);
    if (t) await preparePanel(msg.tabId, t.url);
    return { ok: true };
  },
  "tt:setEnabled": async (msg) => {
    await updateOrigin(msg.origin, { enabled: !!msg.enabled });
    await db.ensurePersisted();
    // The host permission itself must be requested UI-side from the user's
    // gesture; if it wasn't granted we say so instead of silently pretending
    // capture is on.
    await applyPolicy(msg.origin);
    const hostGranted = await inject.hasHostPermission(msg.origin);
    return { ok: true, hostGranted, needsReload: !!msg.enabled && hostGranted };
  },
  "tt:addOrigin": async (msg) => {
    // Allowlist add: enable capture for an origin in advance.
    const origin = originOf(msg.origin);
    if (!origin || !/^https?:/.test(origin)) return { error: "bad origin" };
    await updateOrigin(origin, { enabled: true, denied: false });
    await applyPolicy(origin);
    return { ok: true, hostGranted: await inject.hasHostPermission(origin) };
  },
  "tt:setBlocked": async (msg) => {
    // Denylist: a blocked origin never captures, even if enabled.
    await updateOrigin(msg.origin, { denied: !!msg.blocked });
    await applyPolicy(msg.origin);
    return { ok: true };
  },
  "tt:setTier2": async (msg) => {
    if (!deepCaptureAvailable()) {
      return { error: "Deep Capture needs the Telltale Deep build (this build has no debugger access)." };
    }
    await updateOrigin(msg.origin, { tier2: !!msg.enabled });
    await syncTier2();
    return { ok: true };
  },
  "tt:setRedaction": async (msg) => {
    if (!["shapes", "values"].includes(msg.redaction)) return { error: "bad redaction mode" };
    await updateOrigin(msg.origin, { redaction: msg.redaction });
    await notifyContent(msg.origin);
    return { ok: true };
  },
  "tt:setEnv": async (msg) => { await updateOrigin(msg.origin, { env: msg.env || undefined }); return { ok: true }; },
  "tt:setFingerprints": async (msg) => {
    await chrome.storage.local.set({ ttFingerprints: !!msg.enabled });
    for (const o of await db.all("origins")) await notifyContent(o.origin);
    return { ok: true };
  },
  // The grant happens in the UI's gesture; the worker learns of it here.
  "tt:syncInjection": async () => ({ ok: true, ...(await syncInjection()) }),
  "tt:revokeHost": async (msg) => {
    await inject.unregisterFor(msg.origin);
    return { ok: true, removed: await inject.removeHostPermission(msg.origin) };
  },
  "tt:forget": (msg) => forget(msg.origin),
};
