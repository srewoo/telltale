// @vitest-environment node
// Least-privilege capture: nothing is declared for <all_urls>, so these
// registration mechanics ARE the capture path. If reconcile() is wrong, either
// Telltale captures nothing or it captures somewhere the user never allowed.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import * as inject from "../../extension/src/lib/inject.js";

const A = "https://app.example.com";
const B = "https://other.example.net";
let chrome;

const install = (opts = {}) => { chrome = makeChrome(opts); vi.stubGlobal("chrome", chrome); return chrome; };
const ids = () => [...chrome.scripting._registered.keys()].sort();

beforeEach(() => { install({ grantedOrigins: [`${A}/*`] }); });

describe("keys and patterns", () => {
  it("should derive a stable id-safe key per origin", () => {
    expect(inject.keyFor(A)).toMatch(/^[a-z0-9_]+$/i);
    expect(inject.keyFor(A)).toBe(inject.keyFor(A));
    expect(inject.keyFor(A)).not.toBe(inject.keyFor(B));
  });

  it("should scope the match pattern to one origin, never broader", () => {
    expect(inject.patternFor(A)).toBe("https://app.example.com/*");
    expect(inject.patternFor("https://app.example.com/")).toBe("https://app.example.com/*");
    expect(inject.patternFor(A)).not.toContain("<all_urls>");
  });

  it("should report whether the scripting API is usable", () => {
    expect(inject.available()).toBe(true);
    install({ noScripting: true });
    expect(inject.available()).toBe(false);
  });
});

describe("host permissions", () => {
  it("should report a granted origin and a non-granted one", async () => {
    expect(await inject.hasHostPermission(A)).toBe(true);
    expect(await inject.hasHostPermission(B)).toBe(false);
  });

  it("should request and then hold a grant", async () => {
    expect(await inject.requestHostPermission(B)).toBe(true);
    expect(await inject.hasHostPermission(B)).toBe(true);
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: [`${B}/*`] });
  });

  it("should report a declined request without throwing", async () => {
    install({ denyRequests: true });
    expect(await inject.requestHostPermission(B)).toBe(false);
    expect(await inject.hasHostPermission(B)).toBe(false);
  });

  it("should remove a grant", async () => {
    expect(await inject.removeHostPermission(A)).toBe(true);
    expect(await inject.hasHostPermission(A)).toBe(false);
  });

  it("should survive a missing permissions API", async () => {
    install();
    chrome.permissions = undefined;
    expect(await inject.hasHostPermission(A)).toBe(false);
    expect(await inject.requestHostPermission(A)).toBe(false);
    expect(await inject.removeHostPermission(A)).toBe(false);
  });
});

describe("registerFor", () => {
  it("should register exactly two scripts, one per world, scoped to the origin", async () => {
    expect(await inject.registerFor(A)).toEqual({ ok: true });
    const scripts = [...chrome.scripting._registered.values()];
    expect(scripts).toHaveLength(2);
    expect(scripts.map((s) => s.world).sort()).toEqual(["ISOLATED", "MAIN"]);
    for (const s of scripts) {
      expect(s.matches).toEqual([`${A}/*`]);
      expect(s.runAt).toBe("document_start");
      expect(s.persistAcrossSessions).toBe(true);
      expect(s.allFrames).toBe(true);      // same-origin iframes; `matches` still excludes other sites
    }
  });

  it("should put the interceptor in MAIN and the policy gate in ISOLATED", async () => {
    await inject.registerFor(A);
    const byWorld = Object.fromEntries([...chrome.scripting._registered.values()].map((s) => [s.world, s.js]));
    expect(byWorld.MAIN).toEqual(["src/interceptor.js"]);
    expect(byWorld.ISOLATED).toEqual(["src/content.js"]);
  });

  it("should refuse without the host permission — the whole point", async () => {
    expect(await inject.registerFor(B)).toEqual({ ok: false, reason: "no-permission" });
    expect(ids()).toEqual([]);
  });

  it("should refuse when the scripting API is unavailable", async () => {
    install({ noScripting: true, grantedOrigins: [`${A}/*`] });
    expect(await inject.registerFor(A)).toEqual({ ok: false, reason: "unsupported" });
  });

  it("should be idempotent — re-registering must not throw on a duplicate id", async () => {
    await inject.registerFor(A);
    expect(await inject.registerFor(A)).toEqual({ ok: true });
    expect(ids()).toHaveLength(2);
  });

  it("should report a registration failure as a reason rather than throwing", async () => {
    chrome.scripting.registerContentScripts = vi.fn(() => Promise.reject(new Error("bad pattern")));
    const r = await inject.registerFor(A);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/bad pattern/);
  });
});

describe("unregisterFor", () => {
  it("should remove both of an origin's scripts and leave others alone", async () => {
    await inject.requestHostPermission(B);
    await inject.registerFor(A);
    await inject.registerFor(B);
    expect(ids()).toHaveLength(4);
    expect(await inject.unregisterFor(A)).toBe(true);
    expect(ids().every((id) => id.includes(inject.keyFor(B)))).toBe(true);
  });

  it("should be a no-op when nothing is registered", async () => {
    expect(await inject.unregisterFor(A)).toBe(false);
  });
});

describe("reconcile", () => {
  it("should register the enabled set", async () => {
    const r = await inject.reconcile([A]);
    expect(r.registered).toEqual([A]);
    expect(ids()).toHaveLength(2);
  });

  it("should remove registrations for origins no longer enabled", async () => {
    await inject.requestHostPermission(B);
    await inject.reconcile([A, B]);
    expect(ids()).toHaveLength(4);
    const r = await inject.reconcile([A]);
    expect(r.removed).toEqual([inject.keyFor(B)]);
    expect(ids()).toHaveLength(2);
  });

  it("should skip — and unregister — an origin whose permission was revoked behind our back", async () => {
    await inject.reconcile([A]);
    expect(ids()).toHaveLength(2);
    await inject.removeHostPermission(A);          // e.g. via chrome://extensions
    const r = await inject.reconcile([A]);
    expect(r.skipped).toEqual([A]);
    expect(r.registered).toEqual([]);
    expect(ids()).toEqual([]);                      // never capture without a grant
  });

  it("should be idempotent across repeated runs (worker respawn)", async () => {
    await inject.reconcile([A]);
    const before = ids();
    await inject.reconcile([A]);
    await inject.reconcile([A]);
    expect(ids()).toEqual(before);
  });

  it("should clear everything for an empty enabled set", async () => {
    await inject.reconcile([A]);
    await inject.reconcile([]);
    expect(ids()).toEqual([]);
  });

  it("should report every enabled origin as skipped when scripting is unavailable", async () => {
    install({ noScripting: true, grantedOrigins: [`${A}/*`] });
    expect(await inject.reconcile([A])).toEqual({ registered: [], removed: [], skipped: [A] });
  });

  it("should not touch registrations belonging to other extensions' ids", async () => {
    chrome.scripting._registered.set("someone-else", { id: "someone-else", matches: ["<all_urls>"] });
    await inject.reconcile([A]);
    expect(ids()).toContain("someone-else");
    await inject.reconcile([]);
    expect(ids()).toEqual(["someone-else"]);
  });

  it("registeredKeys should describe which origins are live", async () => {
    await inject.reconcile([A]);
    expect([...(await inject.registeredKeys())]).toEqual([inject.keyFor(A)]);
  });
});
