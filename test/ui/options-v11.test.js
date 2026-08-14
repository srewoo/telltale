// Options-page sections added in v1.1: query-param discriminators (endpoint
// identity) and storage durability (auto-backup, quota, restore).
import { describe, it, expect, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const MODULE = "../../extension/ui/options.js";
const $ = (id) => document.getElementById(id);

const HEALTH = {
  usage: 2 * 1048576, quota: 20 * 1048576, ratio: 0.1, level: "ok",
  lastBackupAt: 1700000000000,
  backup: { ts: 1700000000000, endpoints: 12, slim: false },
  eviction: { lost: false },
};

function mountOptions({ health = HEALTH, calls, storage, failOn = {} } = {}) {
  const chrome = makeChrome({
    storage: storage || { redactDefault: "shapes", notifyFloor: "high", ttPresence: 0.9, ttMinObs: 10 },
    respond: (msg) => {
      calls && calls.push(msg);
      if (msg.type === "tt:listOrigins") return { origins: [] };
      if (msg.type === "tt:getDiscriminators") return { list: ["type", "view"] };
      if (msg.type === "tt:setDiscriminators") return { list: msg.list.map((s) => s.toLowerCase()) };
      if (msg.type === "tt:storageHealth") return health;
      if (msg.type === "tt:makeBackup") return { ok: true, endpoints: 12, slim: false };
      if (failOn[msg.type]) return { error: failOn[msg.type] };
      if (msg.type === "tt:restoreBackup") return { ok: true, restored: 9, skipped: 3 };
      return { ok: true };
    },
  });
  return mount({ html: "options.html", module: MODULE, chrome }).then(() => chrome);
}

describe("query discriminators", () => {
  it("should load the configured list", async () => {
    await mountOptions();
    expect($("discriminators").value).toBe("type, view");
  });

  it("should save an edited list and echo back the normalized form", async () => {
    const calls = [];
    await mountOptions({ calls });
    $("discriminators").value = " Flavour , size ,, ";
    await $("discriminators").onchange({ target: $("discriminators") });
    await settle();
    expect(calls.find((c) => c.type === "tt:setDiscriminators")).toMatchObject({ list: ["Flavour", "size"] });
    expect($("discriminators").value).toBe("flavour, size");
  });

  it("should explain why paging params are treated differently", async () => {
    await mountOptions();
    expect(document.body.textContent).toContain("?page=2");
    expect(document.body.textContent).toMatch(/two contracts, not one/);
  });
});

describe("durability section", () => {
  it("should default auto-backup on and report storage + last backup", async () => {
    await mountOptions();
    expect($("autoBackupSw").classList.contains("off")).toBe(false);
    expect($("storageLbl").textContent).toBe("Storage — 2.0 MB of 20.0 MB");
    expect($("backupLbl").textContent).toContain("12 endpoints");
    expect($("storageWarn").textContent).toBe("");
  });

  it("should reflect a stored opt-out", async () => {
    await mountOptions({ storage: { ttAutoBackup: false } });
    expect($("autoBackupSw").classList.contains("off")).toBe(true);
  });

  it("should persist the auto-backup toggle both ways", async () => {
    const chrome = await mountOptions();
    await $("autoBackupSw").onclick();
    expect(chrome.storage.local._dump().ttAutoBackup).toBe(false);
    await $("autoBackupSw").onclick();
    expect(chrome.storage.local._dump().ttAutoBackup).toBe(true);
  });

  it("should say when no backup has been taken", async () => {
    await mountOptions({ health: { ...HEALTH, backup: null } });
    expect($("backupLbl").textContent).toBe("No backup yet");
  });

  it("should note a slim backup so the user knows drift history was dropped", async () => {
    await mountOptions({ health: { ...HEALTH, backup: { ts: 1, endpoints: 12, slim: true } } });
    expect($("backupLbl").textContent).toContain("schemas only");
  });

  it("should warn as the quota fills and escalate when critical", async () => {
    await mountOptions({ health: { ...HEALTH, level: "warn", ratio: 0.84 } });
    expect($("storageWarn").textContent).toBe("Storage is 84% full.");
    await mountOptions({ health: { ...HEALTH, level: "critical", ratio: 0.96 } });
    expect($("storageWarn").textContent).toMatch(/96% full — eviction is likely/);
  });

  it("should lead with data loss over a quota warning", async () => {
    await mountOptions({ health: { ...HEALTH, level: "critical", ratio: 0.99,
      eviction: { lost: true, was: 12, hasBackup: true } } });
    expect($("storageWarn").textContent).toMatch(/12 endpoints are gone/);
    expect($("storageWarn").textContent).toContain("Restore is available.");
  });

  it("should admit when a loss is unrecoverable", async () => {
    await mountOptions({ health: { ...HEALTH, eviction: { lost: true, was: 5, hasBackup: false } } });
    expect($("storageWarn").textContent).toContain("No backup was available");
  });

  it("should back up on demand and confirm", async () => {
    const calls = [];
    await mountOptions({ calls });
    await $("backupNowBtn").onclick();
    await settle();
    expect(calls.some((c) => c.type === "tt:makeBackup")).toBe(true);
    expect($("storageStatus").textContent).toContain("Backed up 12 endpoints");
    // The health line must not be clobbered by the confirmation, or vice versa.
    expect($("storageWarn").textContent).toBe("");
  });

  it("should restore on demand and report what was skipped", async () => {
    const calls = [];
    await mountOptions({ calls });
    await $("restoreNowBtn").onclick();
    await settle();
    expect(calls.some((c) => c.type === "tt:restoreBackup")).toBe(true);
    expect($("storageStatus").textContent).toContain("Restored 9 endpoints (3 already present)");
  });

  it("should surface a restore failure", async () => {
    const calls = [];
    await mountOptions({ calls, failOn: { "tt:restoreBackup": "no backup available" } });
    await $("restoreNowBtn").onclick();
    await settle();
    expect($("storageStatus").textContent).toContain("no backup available");
  });

  it("should degrade gracefully when storage stats are unavailable", async () => {
    await mountOptions({ health: {} });
    expect($("backupLbl").textContent).toBe("unavailable");
  });
});
