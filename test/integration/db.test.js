// @vitest-environment node
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import * as db from "../../extension/src/lib/db.js";

beforeAll(() => {
  // db.quota()/ensurePersisted() touch navigator.storage; node has no navigator.
  vi.stubGlobal("navigator", {
    storage: {
      persist: vi.fn().mockResolvedValue(true),
      persisted: vi.fn().mockResolvedValue(false),
      estimate: vi.fn().mockResolvedValue({ usage: 2048, quota: 1048576 }),
    },
  });
});

describe("db open + CRUD", () => {
  it("should open the database and create all object stores", async () => {
    const handle = await db.open();
    expect([...handle.objectStoreNames].sort()).toEqual(
      ["baselines", "drifts", "meta", "origins", "signatures", "specs", "suppressions"],
    );
  });

  it("should put and get a signature record", async () => {
    await db.put("signatures", { id: "sig-1", origin: "https://a.com", label: "GET /x" });
    const rec = await db.get("signatures", "sig-1");
    expect(rec.label).toBe("GET /x");
  });

  it("should query by the origin index", async () => {
    await db.put("signatures", { id: "sig-2", origin: "https://a.com", label: "GET /y" });
    await db.put("signatures", { id: "sig-3", origin: "https://b.com", label: "GET /z" });
    const a = await db.allByIndex("signatures", "origin", "https://a.com");
    expect(a.map((r) => r.id).sort()).toEqual(["sig-1", "sig-2"]);
  });

  it("should auto-increment drift ids and scan all", async () => {
    await db.put("drifts", { origin: "https://a.com", signatureId: "sig-1", type: "type_changed" });
    await db.put("drifts", { origin: "https://a.com", signatureId: "sig-1", type: "first_null" });
    const all = await db.all("drifts");
    expect(all.length).toBe(2);
    expect(all.every((d) => typeof d.id === "number")).toBe(true);
  });

  it("should delete a record", async () => {
    await db.put("meta", { key: "m1", classes: ["2xx"] });
    await db.del("meta", "m1");
    expect(await db.get("meta", "m1")).toBeUndefined();
  });
});

describe("forgetOrigin", () => {
  it("should delete only the targeted origin's signatures + drifts", async () => {
    await db.put("origins", { origin: "https://a.com", enabled: true });
    await db.forgetOrigin("https://a.com");

    expect(await db.allByIndex("signatures", "origin", "https://a.com")).toEqual([]);
    expect(await db.allByIndex("drifts", "origin", "https://a.com")).toEqual([]);
    expect(await db.get("origins", "https://a.com")).toBeUndefined();
    // b.com untouched
    expect((await db.allByIndex("signatures", "origin", "https://b.com")).length).toBe(1);
  });
});

describe("durability signals", () => {
  it("ensurePersisted should request persistence and return its result", async () => {
    navigator.storage.persisted.mockResolvedValueOnce(false);
    navigator.storage.persist.mockResolvedValueOnce(true);
    expect(await db.ensurePersisted()).toBe(true);
  });

  it("ensurePersisted should short-circuit if already persisted", async () => {
    navigator.storage.persisted.mockResolvedValueOnce(true);
    expect(await db.ensurePersisted()).toBe(true);
  });

  it("ensurePersisted should return false when the API is missing", async () => {
    const saved = navigator.storage;
    navigator.storage = undefined;
    expect(await db.ensurePersisted()).toBe(false);
    navigator.storage = saved;
  });

  it("quota should return the storage estimate", async () => {
    expect(await db.quota()).toEqual({ usage: 2048, quota: 1048576 });
  });
});
