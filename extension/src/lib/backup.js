// Telltale — storage durability (§12 "IndexedDB eviction = total contract loss").
//
// Local-first means the learned contract has no second home, so the PRD rates
// eviction Critical. `unlimitedStorage` makes eviction unlikely, not impossible
// (a user clearing site data, a profile reset, a corrupted store). This module
// adds the three things that were missing: a quota signal before you hit the
// wall, an eviction detector that survives the eviction, and an automatic
// backup you can restore from.
//
// The sentinel and the backup live in chrome.storage.local — deliberately NOT
// IndexedDB. A tripwire stored inside the thing it is watching cannot report
// that the thing was wiped.
import * as db from "./db.js";
import { recordToJSON, recordFromJSON } from "./serialize.js";

export const QUOTA_WARN = 0.8;
export const QUOTA_CRITICAL = 0.92;
export const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const MAX_BACKUP_BYTES = 4 * 1024 * 1024;
export const BACKUP_VERSION = 1;

const K = { backup: "ttBackup", prev: "ttBackupPrev", at: "ttBackupAt", sentinel: "ttSentinel" };

/**
 * chrome.storage.local, typed loosely: what comes back is our own data, and
 * restore() validates it before use.
 * @returns {{get: (k: any) => Promise<Record<string, any>>, set: (v: object) => Promise<void>} | undefined}
 */
const area = () => /** @type {any} */ (chrome?.storage?.local);

// ---- quota -----------------------------------------------------------------
export async function storageHealth() {
  const q = await db.quota();
  const usage = q.usage || 0, quota = q.quota || 0;
  const ratio = quota > 0 ? usage / quota : 0;
  const level = ratio >= QUOTA_CRITICAL ? "critical" : ratio >= QUOTA_WARN ? "warn" : "ok";
  const { [K.at]: at } = (await area()?.get(K.at)) || {};
  return { usage, quota, ratio, level, lastBackupAt: at || null };
}

// ---- snapshot / restore ----------------------------------------------------
/**
 * Full contract snapshot. `slim` drops drift history (the recoverable part) so
 * the schemas — the part that cannot be re-derived without re-observing all the
 * traffic — always fit.
 */
export async function snapshot(ts = 0, slim = false) {
  const [signatures, origins, suppressions, baselines, drifts] = await Promise.all([
    db.all("signatures"), db.all("origins"), db.all("suppressions"),
    db.all("baselines").catch(() => []),
    slim ? Promise.resolve([]) : db.all("drifts"),
  ]);
  return {
    v: BACKUP_VERSION, ts, slim,
    signatures: signatures.map(recordToJSON),
    origins, suppressions,
    baselines: baselines.map((b) => ({ ...recordToJSON(b) })),
    drifts,
  };
}

/**
 * Write a backup into chrome.storage.local, rotating the previous one. Falls
 * back to a slim snapshot when the full one is too big to be worth keeping.
 */
export async function writeBackup(ts = 0) {
  const a = area();
  if (!a) return { ok: false, reason: "no storage" };
  let snap = await snapshot(ts, false);
  let json = JSON.stringify(snap);
  if (json.length > MAX_BACKUP_BYTES) {
    snap = await snapshot(ts, true);
    json = JSON.stringify(snap);
  }
  const { [K.backup]: current } = await a.get(K.backup);
  const write = { [K.backup]: snap, [K.at]: ts };
  if (current) write[K.prev] = current;
  await a.set(write);
  await updateSentinel(snap.signatures.length, ts);
  return { ok: true, bytes: json.length, slim: snap.slim, endpoints: snap.signatures.length };
}

// Forgetting an origin must reach the backups too, or a restore brings it back.
export async function dropOriginFromBackups(origin) {
  const a = area();
  if (!a) return;
  const stored = await a.get([K.backup, K.prev]);
  const host = (() => { try { return new URL(origin).host; } catch { return origin; } })();
  const mine = (r) => r.origin === origin || String(r.signatureId || "").split("|")[1] === host;
  for (const key of [K.backup, K.prev]) {
    const snap = stored[key];
    if (!snap) continue;
    const cleaned = { ...snap };
    for (const list of ["signatures", "origins", "suppressions", "baselines", "drifts"]) {
      cleaned[list] = (snap[list] || []).filter((r) => !mine(r));
    }
    await a.set({ [key]: cleaned });
  }
}

// Throttled: called opportunistically from the observation pipeline.
export async function maybeAutoBackup(ts = 0) {
  const a = area();
  if (!a) return { skipped: "no storage" };
  const { [K.at]: at, ttAutoBackup } = await a.get([K.at, "ttAutoBackup"]);
  if (ttAutoBackup === false) return { skipped: "disabled" };
  // `at != null`, not `at` — a legitimately-zero timestamp must still throttle.
  if (at != null && ts - at < BACKUP_INTERVAL_MS) return { skipped: "throttled" };
  return writeBackup(ts);
}

export async function readBackup(which = "latest") {
  const a = area();
  if (!a) return null;
  const key = which === "prev" ? K.prev : K.backup;
  const got = await a.get(key);
  return got?.[key] || null;
}

/**
 * Restore a snapshot into IndexedDB. Additive by default: existing records win
 * unless `overwrite` is set, so restoring after a partial loss can't discard
 * contracts learned since the backup.
 */
export async function restore(snap, { overwrite = false } = {}) {
  if (!snap || !Array.isArray(snap.signatures)) throw new Error("Backup is empty or malformed.");
  if (snap.v > BACKUP_VERSION) throw new Error(`Backup was written by a newer version (v${snap.v}).`);
  let restored = 0, skipped = 0;
  for (const raw of snap.signatures) {
    const existing = await db.get("signatures", raw.id);
    if (existing && !overwrite) { skipped++; continue; }
    await db.put("signatures", recordFromJSON(raw));
    restored++;
  }
  for (const o of snap.origins || []) {
    const existing = await db.get("origins", o.origin);
    if (!existing || overwrite) await db.put("origins", o);
  }
  for (const s of snap.suppressions || []) await db.put("suppressions", s);
  for (const b of snap.baselines || []) {
    const existing = await db.get("baselines", b.id);
    if (!existing || overwrite) await db.put("baselines", recordFromJSON(b));
  }
  return { restored, skipped, drifts: (snap.drifts || []).length, slim: !!snap.slim };
}

// ---- eviction detection ----------------------------------------------------
async function updateSentinel(endpoints, ts) {
  await area()?.set({ [K.sentinel]: { endpoints, ts } });
}

/**
 * Record that the user deliberately removed data ("forget this origin"). Without
 * this, forgetting the last origin looks exactly like an eviction: the store is
 * empty and the tripwire says it shouldn't be. Deliberate deletion must never
 * raise a data-loss alarm.
 */
export async function noteIntentionalClear(ts = 0) {
  let actual = 0;
  try { actual = (await db.all("signatures")).length; } catch { /* keep 0 */ }
  await updateSentinel(actual, ts);
  return { endpoints: actual };
}

/**
 * Did the store get wiped underneath us? The sentinel records how many
 * endpoints we last knew about; if that was non-zero and IndexedDB now holds
 * none, the contract was evicted rather than never learned.
 */
export async function evictionCheck(ts = 0) {
  const a = area();
  if (!a) return { lost: false };
  const { [K.sentinel]: sentinel } = await a.get(K.sentinel);
  let actual;
  try { actual = (await db.all("signatures")).length; } catch { return { lost: false }; }
  if (sentinel && sentinel.endpoints > 0 && actual === 0) {
    const backup = await readBackup("latest");
    return { lost: true, was: sentinel.endpoints, since: sentinel.ts,
      hasBackup: !!backup, backupAt: backup?.ts || null, backupEndpoints: backup?.signatures?.length || 0 };
  }
  // Keep the tripwire current so the next check compares against reality.
  if (actual !== sentinel?.endpoints) await updateSentinel(actual, ts);
  return { lost: false, endpoints: actual };
}
