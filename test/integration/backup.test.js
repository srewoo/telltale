// @vitest-environment node
// Storage durability (§12): the PRD rates IndexedDB eviction Critical because
// the learned contract has no second home. These tests cover the three things
// that give it one — a quota signal, a tripwire that survives the eviction, and
// a restorable backup.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { schemaFromRepeated } from "../helpers/fixtures.js";
import { observe } from "../../extension/src/lib/inference.js";
import { buildShape } from "../../extension/src/lib/shape.js";

let db, backup, chrome;
const ORIGIN = "https://app.example.com";
let estimate = { usage: 1024, quota: 1048576 };

beforeAll(async () => {
  // One DB connection for the file: deleting the database while the module holds
  // an open handle deadlocks fake-indexeddb, so tests clear stores instead.
  vi.stubGlobal("navigator", { storage: {
    persist: vi.fn().mockResolvedValue(true),
    persisted: vi.fn().mockResolvedValue(true),
    estimate: vi.fn(() => Promise.resolve(estimate)),
  } });
  db = await import("../../extension/src/lib/db.js");
  backup = await import("../../extension/src/lib/backup.js");
});

// Each test gets empty stores and empty extension storage so throttling and
// sentinel state can't leak between cases.
async function fresh({ usage = 1024, quota = 1048576 } = {}) {
  estimate = { usage, quota };
  chrome = makeChrome({ tabs: [{ id: 1, url: `${ORIGIN}/p` }] });
  vi.stubGlobal("chrome", chrome);
  for (const store of ["signatures", "drifts", "origins", "suppressions", "baselines", "specs", "meta"]) {
    for (const row of await db.all(store)) {
      await db.del(store, row.id ?? row.origin ?? row.key);
    }
  }
}

async function seed(n = 3) {
  for (let i = 0; i < n; i++) {
    await db.put("signatures", {
      id: `rest|h|GET|/r${i}|2xx`, origin: ORIGIN, label: `GET /r${i}`, kind: "rest",
      method: "GET", path: `/r${i}`, statusClass: "2xx",
      schema: schemaFromRepeated({ id: 1, name: "x" }, 12), firstSeen: 1, lastSeen: 2,
    });
  }
  await db.put("origins", { origin: ORIGIN, enabled: true, redaction: "shapes" });
  await db.put("drifts", { origin: ORIGIN, signatureId: "rest|h|GET|/r0|2xx", type: "type_changed", path: "$.id", ts: 5 });
}

beforeEach(async () => { await fresh(); });

describe("storageHealth", () => {
  it("should report ok well below the warning line", async () => {
    const h = await backup.storageHealth();
    expect(h.level).toBe("ok");
    expect(h.ratio).toBeCloseTo(1024 / 1048576);
  });

  it("should warn at 80% and escalate at 92%", async () => {
    await fresh({ usage: 850_000, quota: 1_000_000 });
    expect((await backup.storageHealth()).level).toBe("warn");
    await fresh({ usage: 950_000, quota: 1_000_000 });
    expect((await backup.storageHealth()).level).toBe("critical");
  });

  it("should not divide by a zero quota", async () => {
    await fresh({ usage: 0, quota: 0 });
    const h = await backup.storageHealth();
    expect(h.ratio).toBe(0);
    expect(h.level).toBe("ok");
  });
});

describe("snapshot + restore", () => {
  it("should snapshot every store that holds contract state", async () => {
    await seed();
    const snap = await backup.snapshot(100);
    expect(snap.signatures).toHaveLength(3);
    expect(snap.origins).toHaveLength(1);
    expect(snap.drifts).toHaveLength(1);
    expect(snap.v).toBe(backup.BACKUP_VERSION);
    expect(snap.ts).toBe(100);
  });

  it("a slim snapshot should drop drift history but never the schemas", async () => {
    await seed();
    const snap = await backup.snapshot(100, true);
    expect(snap.signatures).toHaveLength(3);
    expect(snap.drifts).toEqual([]);
    expect(snap.slim).toBe(true);
  });

  it("should survive a JSON round-trip and restore a usable schema", async () => {
    await seed(1);
    const snap = JSON.parse(JSON.stringify(await backup.snapshot(1)));
    await db.del("signatures", "rest|h|GET|/r0|2xx");
    const r = await backup.restore(snap);
    expect(r.restored).toBe(1);
    const rec = await db.get("signatures", "rest|h|GET|/r0|2xx");
    // The restored schema must still be able to accumulate — the Set-through-
    // JSON trap that would otherwise throw on the very next observation.
    expect(() => observe(rec.schema, buildShape({ id: 2, name: "y" }, 0), 9)).not.toThrow();
    expect(rec.schema.root.children.name.distinctValues).toBeInstanceOf(Set);
  });

  it("should be additive by default so a restore can't discard newer learning", async () => {
    await seed(1);
    const snap = await backup.snapshot(1);
    const rec = await db.get("signatures", "rest|h|GET|/r0|2xx");
    rec.label = "LEARNED SINCE BACKUP";
    await db.put("signatures", rec);
    const r = await backup.restore(snap);
    expect(r.skipped).toBe(1);
    expect((await db.get("signatures", "rest|h|GET|/r0|2xx")).label).toBe("LEARNED SINCE BACKUP");
  });

  it("should overwrite on request", async () => {
    await seed(1);
    const snap = await backup.snapshot(1);
    const rec = await db.get("signatures", "rest|h|GET|/r0|2xx");
    rec.label = "CHANGED";
    await db.put("signatures", rec);
    await backup.restore(snap, { overwrite: true });
    expect((await db.get("signatures", "rest|h|GET|/r0|2xx")).label).toBe("GET /r0");
  });

  it("should restore baselines too", async () => {
    await seed(1);
    await db.put("baselines", { id: "rest|h|GET|/r0|2xx", origin: ORIGIN, label: "GET /r0", source: "pinned", ts: 1, schema: schemaFromRepeated({ a: 1 }, 5) });
    const snap = JSON.parse(JSON.stringify(await backup.snapshot(1)));
    await db.del("baselines", "rest|h|GET|/r0|2xx");
    await backup.restore(snap);
    const b = await db.get("baselines", "rest|h|GET|/r0|2xx");
    expect(b.schema.root.children.a.distinctValues).toBeInstanceOf(Set);
  });

  it("should reject a malformed or future-version backup", async () => {
    await expect(backup.restore(null)).rejects.toThrow(/empty or malformed/);
    await expect(backup.restore({ signatures: "nope" })).rejects.toThrow(/empty or malformed/);
    await expect(backup.restore({ v: 99, signatures: [] })).rejects.toThrow(/newer version/);
  });
});

describe("writeBackup + rotation", () => {
  it("should write a backup, a timestamp and a sentinel", async () => {
    await seed();
    const r = await backup.writeBackup(1000);
    expect(r).toMatchObject({ ok: true, endpoints: 3 });
    const dump = chrome.storage.local._dump();
    expect(dump.ttBackup.signatures).toHaveLength(3);
    expect(dump.ttBackupAt).toBe(1000);
    expect(dump.ttSentinel).toMatchObject({ endpoints: 3 });
  });

  it("should rotate the previous backup rather than losing it", async () => {
    await seed(1);
    await backup.writeBackup(1000);
    await seed(2);
    await backup.writeBackup(2000);
    const dump = chrome.storage.local._dump();
    expect(dump.ttBackup.ts).toBe(2000);
    expect(dump.ttBackupPrev.ts).toBe(1000);
    expect(await backup.readBackup("prev")).toMatchObject({ ts: 1000 });
  });
});

describe("maybeAutoBackup throttling", () => {
  it("should write the first time and then hold off for a day", async () => {
    await seed();
    expect(await backup.maybeAutoBackup(0)).toMatchObject({ ok: true });
    expect(await backup.maybeAutoBackup(1000)).toMatchObject({ skipped: "throttled" });
    expect(await backup.maybeAutoBackup(backup.BACKUP_INTERVAL_MS + 1)).toMatchObject({ ok: true });
  });

  it("should respect the user's opt-out", async () => {
    await seed();
    await chrome.storage.local.set({ ttAutoBackup: false });
    expect(await backup.maybeAutoBackup(0)).toMatchObject({ skipped: "disabled" });
  });
});

describe("evictionCheck", () => {
  it("should report no loss on a first run with an empty store", async () => {
    expect(await backup.evictionCheck(1)).toMatchObject({ lost: false, endpoints: 0 });
  });

  it("should keep the tripwire current as endpoints are learned", async () => {
    await seed(2);
    await backup.evictionCheck(1);
    expect(chrome.storage.local._dump().ttSentinel).toMatchObject({ endpoints: 2 });
  });

  it("should detect a wipe — the tripwire lives outside IndexedDB, so it survives", async () => {
    await seed(3);
    await backup.writeBackup(500);
    // Simulate eviction: IndexedDB is emptied, chrome.storage.local is not.
    for (const s of await db.all("signatures")) await db.del("signatures", s.id);
    const ev = await backup.evictionCheck(600);
    expect(ev).toMatchObject({ lost: true, was: 3, hasBackup: true, backupEndpoints: 3 });
  });

  it("should admit when there is nothing to restore from", async () => {
    await seed(2);
    await backup.evictionCheck(1);                       // sets the sentinel, no backup
    for (const s of await db.all("signatures")) await db.del("signatures", s.id);
    expect(await backup.evictionCheck(2)).toMatchObject({ lost: true, was: 2, hasBackup: false });
  });

  it("should not cry eviction when the user deliberately forgets every origin", async () => {
    // Deliberate deletion and eviction look identical from IndexedDB alone, so
    // the forget path explicitly resets the tripwire.
    await seed(2);
    await backup.evictionCheck(1);
    await db.forgetOrigin(ORIGIN);
    await backup.noteIntentionalClear(2);                // what tt:forget does
    expect(await backup.evictionCheck(3)).toMatchObject({ lost: false });
  });

  it("noteIntentionalClear should report the surviving endpoint count", async () => {
    await seed(2);
    expect(await backup.noteIntentionalClear(1)).toEqual({ endpoints: 2 });
    expect(chrome.storage.local._dump().ttSentinel).toMatchObject({ endpoints: 2 });
  });
});
