// Telltale — drift rows: de-duplication, retention, badge and notifications.
import * as db from "../lib/db.js";
import { originOf } from "./policy.js";

const DAY = 24 * 60 * 60 * 1000;
export const KEEP_ACKNOWLEDGED_MS = 30 * DAY;
export const MAX_ROWS_PER_ORIGIN = 500;
const RANK = { low: 0, medium: 1, high: 2 };
const rank = (severity) => RANK[severity] ?? 0;

// Their "after" is a measurement that moves on every response, so it can't be
// part of what makes two findings the same.
const MEASURED = new Set(["latency_spike", "error_rate", "value_range"]);

// Identity of a drift finding: same field, same violation, same contract it
// violated, same direction.
const driftKey = (d) =>
  `${d.side || "response"}|${d.vs || "learned"}|${d.type}|${d.path}|${MEASURED.has(d.type) ? "" : d.after ?? ""}`;

/**
 * One open row per distinct violation, with a recurrence count. A pinned
 * baseline never absorbs a change, so inserting a row per occurrence would mean
 * one for every single response, forever.
 */
export async function recordDrifts(origin, sig, events, ts) {
  const open = (await db.allByIndex("drifts", "signatureId", sig.id)).filter((d) => !d.acknowledged);
  const byKey = new Map(open.map((d) => [driftKey(d), d]));
  const fresh = [];
  for (const e of events) {
    const existing = byKey.get(driftKey(e));
    if (existing) {
      await db.put("drifts", { ...existing, after: e.after, count: (existing.count || 1) + 1, ts });
      continue;
    }
    await db.put("drifts", { origin, signatureId: sig.id, label: sig.label, ...e, ts, count: 1, acknowledged: false });
    fresh.push(e);
  }
  // Only a genuinely new violation is worth interrupting someone for.
  if (fresh.length) await notifyWorst(sig, fresh);
}

/** Rows to delete: old acknowledged ones, then whatever exceeds the cap (acknowledged and oldest first). */
export function expiredRows(rows, now) {
  const stale = rows.filter((d) => d.acknowledged && now - d.ts > KEEP_ACKNOWLEDGED_MS);
  const gone = new Set(stale);
  const kept = rows.filter((d) => !gone.has(d));
  const excess = Math.max(0, kept.length - MAX_ROWS_PER_ORIGIN);
  const byWorth = kept.sort((a, b) => Number(!!b.acknowledged) - Number(!!a.acknowledged) || a.ts - b.ts);
  return [...stale, ...byWorth.slice(0, excess)];
}

export async function pruneDrifts(origin, now) {
  const expired = expiredRows(await db.allByIndex("drifts", "origin", origin), now);
  await Promise.all(expired.map((d) => db.del("drifts", d.id)));
  return expired.length;
}

export async function acknowledgeAll(origin) {
  const rows = await db.allByIndex("drifts", "origin", origin);
  await Promise.all(rows.filter((d) => !d.acknowledged).map((d) => db.put("drifts", { ...d, acknowledged: true })));
}

// ---- surfacing ---------------------------------------------------------------
export async function refreshBadge(origin) {
  const open = (await db.allByIndex("drifts", "origin", origin)).filter((d) => !d.acknowledged);
  const text = open.length > 999 ? "999+" : open.length ? String(open.length) : "";
  const color = open.some((d) => d.severity === "high") ? "#B5552E" : "#9A6B1E";
  for (const t of await chrome.tabs.query({})) {
    if (!t.id || originOf(t.url) !== origin) continue;
    chrome.action.setBadgeText({ tabId: t.id, text }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId: t.id, color }).catch(() => {});
  }
}

function notify(title, message, priority) {
  chrome.notifications?.create?.({ type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message, priority },
    () => void chrome.runtime.lastError);
}

const TITLES = {
  field_disappeared: "Field disappeared", error_rate: "API is failing", latency_spike: "API slowed down",
  content_type_changed: "Endpoint stopped returning JSON", deprecated: "API deprecation announced",
};

// Notification severity floor (off | medium | high). Default: high only.
async function notifyWorst(sig, events) {
  const { notifyFloor = "high" } = await chrome.storage.local.get("notifyFloor");
  if (notifyFloor === "off") return;
  const worst = events.filter((e) => rank(e.severity) >= rank(notifyFloor)).sort((a, b) => rank(b.severity) - rank(a.severity))[0];
  if (worst) notify(`Telltale — ${TITLES[worst.type] || "Contract drift"}`, `${sig.label}\n${worst.path}: ${worst.before} → ${worst.after}`, 1);
}

export function notifyEviction(ev) {
  notify("Telltale — learned contracts were lost", ev.hasBackup
    ? `Browser storage was cleared (${ev.was} endpoints). A backup from ${new Date(ev.backupAt).toLocaleDateString()} can be restored from Options.`
    : `Browser storage was cleared (${ev.was} endpoints). No backup was available.`, 2);
}
