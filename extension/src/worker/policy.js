// Telltale — per-origin policy, tunable thresholds, and which origins have
// capture scripts registered.
import * as db from "../lib/db.js";
import { CONF } from "../lib/inference.js";
import { setDiscriminators } from "../lib/signature.js";
import * as inject from "../lib/inject.js";

export const hostOf = (origin) => { try { return new URL(origin).host; } catch { return origin; } };
export const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

// Deep Capture (Tier-2) only exists in the separate "Telltale Deep" build, which
// is the only one that carries the `debugger` permission. The standard build
// hides the control rather than offering something it cannot do.
export const deepCaptureAvailable = () => !!chrome.debugger;

export async function getPolicy(origin) {
  const rec = await db.get("origins", origin);
  if (!rec) return { enabled: false, redaction: "shapes", tier2: false, denied: false };
  // A denied (denylisted) origin never captures, even if previously enabled.
  return { enabled: !!rec.enabled && !rec.denied, redaction: rec.redaction || "shapes",
    tier2: !!rec.tier2, denied: !!rec.denied };
}

// Random per install and never leaves it, so fingerprints from two browsers
// cannot be compared. Absent when the user turned fingerprints off.
async function fingerprintSalt() {
  const { ttFingerprints, ttSalt } = await chrome.storage.local.get(["ttFingerprints", "ttSalt"]);
  if (ttFingerprints === false) return undefined;
  if (ttSalt) return ttSalt;
  const salt = crypto.randomUUID();
  await chrome.storage.local.set({ ttSalt: salt });
  return salt;
}

// What the capture side needs: the policy plus the salt for enum fingerprints.
export async function capturePolicy(origin) {
  const policy = await getPolicy(origin);
  return policy.enabled && policy.redaction === "shapes" ? { ...policy, salt: await fingerprintSalt() } : policy;
}

/** Create or update an origin's record, starting from the user's defaults. */
export async function updateOrigin(origin, changes) {
  let rec = await db.get("origins", origin);
  if (!rec) {
    const { redactDefault = "shapes" } = await chrome.storage.local.get("redactDefault");
    rec = { origin, enabled: false, redaction: redactDefault };
  }
  await db.put("origins", Object.assign(rec, changes));
}

// Confidence thresholds are tunable (6.3). Stored globally and applied by
// mutating the shared CONF object the inference/drift modules read at call time.
// Query-param discriminators (6.1) load the same way.
export async function loadThresholds() {
  const { ttPresence, ttMinObs, ttDiscriminators } =
    await chrome.storage.local.get(["ttPresence", "ttMinObs", "ttDiscriminators"]);
  if (typeof ttPresence === "number") CONF.presence = ttPresence;
  if (typeof ttMinObs === "number") CONF.minObs = ttMinObs;
  if (Array.isArray(ttDiscriminators)) setDiscriminators(ttDiscriminators);
}

// Keep registered content scripts in step with the enabled set. Cheap and
// idempotent, so it runs after every policy or permission change.
export async function syncInjection() {
  try {
    const origins = await db.all("origins");
    return await inject.reconcile(origins.filter((o) => o.enabled && !o.denied).map((o) => o.origin));
  } catch (e) {
    console.error("[telltale] could not sync content scripts", e);
    return null;
  }
}
