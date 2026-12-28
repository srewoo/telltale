// @vitest-environment node
// The install prompt is the product's biggest adoption barrier, so the shape of
// it is a tested invariant, not a convention: no declared host access, no
// declared content scripts, no `debugger` in the standard build. Plus the worker
// behaviour that makes per-origin registration actually work.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeChrome } from "../helpers/chrome-mock.js";
import { VARIANTS, assertVariantInvariants } from "../../scripts/build.mjs";
import * as inject from "../../extension/src/lib/inject.js";

const ORIGIN = "https://app.example.com";
const PATTERN = `${ORIGIN}/*`;

// ---------------------------------------------------------------------------
describe("manifest least-privilege invariants", () => {
  let manifest;
  beforeAll(async () => {
    manifest = JSON.parse(await readFile(join(process.cwd(), "extension", "manifest.json"), "utf8"));
  });

  it("should declare no content scripts — they are registered per origin at runtime", () => {
    expect(manifest.content_scripts).toBeUndefined();
  });

  it("should declare no host permissions", () => {
    expect(manifest.host_permissions).toEqual([]);
  });

  it("should keep site access optional, so the install prompt mentions no websites", () => {
    expect(manifest.optional_host_permissions).toEqual(["http://*/*", "https://*/*"]);
  });

  it("should not ship `debugger` in the standard build", () => {
    expect(manifest.permissions).not.toContain("debugger");
  });

  it("should request `scripting`, which runtime registration needs", () => {
    expect(manifest.permissions).toContain("scripting");
  });

  it("should no longer need web_accessible_resources for the interceptor", () => {
    // A MAIN-world registration injects the file directly; exposing it to
    // <all_urls> would be another broad declaration for nothing.
    expect(manifest.web_accessible_resources).toBeUndefined();
  });

  it("should pass its own build-time invariant check", () => {
    expect(assertVariantInvariants(manifest)).toEqual([]);
  });

  it("should FAIL the invariant check if any of them regress", () => {
    expect(assertVariantInvariants({ ...manifest, permissions: [...manifest.permissions, "debugger"] })[0]).toMatch(/debugger/);
    expect(assertVariantInvariants({ ...manifest, host_permissions: ["https://*/*"] })[0]).toMatch(/host_permissions/);
    expect(assertVariantInvariants({ ...manifest, content_scripts: [{ matches: ["<all_urls>"] }] })[0]).toMatch(/content_scripts/);
    expect(assertVariantInvariants({ ...manifest, permissions: ["storage"] })[0]).toMatch(/scripting/);
  });
});

describe("build variants", () => {
  let manifest;
  beforeAll(async () => {
    manifest = JSON.parse(await readFile(join(process.cwd(), "extension", "manifest.json"), "utf8"));
  });

  it("standard should be the committed manifest untouched", () => {
    expect(VARIANTS.standard.transform(manifest)).toEqual(manifest);
  });

  it("deep should add exactly `debugger` and a distinguishable name", () => {
    const deep = VARIANTS.deep.transform(manifest);
    expect(deep.permissions.filter((p) => !manifest.permissions.includes(p))).toEqual(["debugger"]);
    expect(deep.name).toContain("(Deep)");
    expect(deep.host_permissions).toEqual([]);          // deep is not a licence to broaden
    expect(deep.content_scripts).toBeUndefined();
  });

  it("the two variants should produce different zip names", () => {
    expect(VARIANTS.standard.suffix).not.toBe(VARIANTS.deep.suffix);
  });
});

// ---------------------------------------------------------------------------
describe("worker: per-origin registration", () => {
  let chrome, send;
  const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    vi.stubGlobal("navigator", { storage: {
      persist: vi.fn().mockResolvedValue(true),
      persisted: vi.fn().mockResolvedValue(true),
      estimate: vi.fn().mockResolvedValue({ usage: 1024, quota: 1048576 }),
    } });
    chrome = makeChrome({ tabs: [{ id: 1, url: `${ORIGIN}/page` }], storage: { ttAutoBackup: false } });
    vi.stubGlobal("chrome", chrome);
    await import("../../extension/src/background.js");
    send = chrome.dispatchMessage;
  });

  it("should register nothing before any origin is enabled", async () => {
    expect(chrome.scripting._registered.size).toBe(0);
  });

  it("should report no capture capability for an unknown origin", async () => {
    const r = await send({ type: "tt:captureState", origin: ORIGIN });
    expect(r).toMatchObject({ hostGranted: false, registered: false, supported: true });
  });

  it("should enable WITHOUT registering when the host grant is missing", async () => {
    // The UI is responsible for the prompt (only it has a user gesture). If it
    // is skipped, the worker must not silently pretend capture is running.
    const r = await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
    expect(r).toMatchObject({ ok: true, hostGranted: false, needsReload: false });
    expect(chrome.scripting._registered.size).toBe(0);
  });

  it("should register once the grant arrives, and ask for a reload", async () => {
    await chrome.permissions.request({ origins: [PATTERN] });     // what the popup does
    const r = await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
    expect(r).toMatchObject({ ok: true, hostGranted: true, needsReload: true });
    expect(chrome.scripting._registered.size).toBe(2);
    const scripts = [...chrome.scripting._registered.values()];
    expect(scripts.every((s) => s.matches[0] === PATTERN)).toBe(true);
  });

  it("should surface capture state on the panel payload", async () => {
    const p = await send({ type: "tt:panelData", tabId: 1 });
    expect(p.capture).toMatchObject({ hostGranted: true, registered: true });
  });

  it("should unregister when the origin is paused, but keep the grant so resume needs no prompt", async () => {
    await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: false });
    expect(chrome.scripting._registered.size).toBe(0);
    expect(await inject.hasHostPermission(ORIGIN)).toBe(true);
    const r = await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
    expect(r.hostGranted).toBe(true);
    expect(chrome.scripting._registered.size).toBe(2);
  });

  it("should unregister a blocked origin even while enabled", async () => {
    await send({ type: "tt:setBlocked", origin: ORIGIN, blocked: true });
    expect(chrome.scripting._registered.size).toBe(0);
    await send({ type: "tt:setBlocked", origin: ORIGIN, blocked: false });
    expect(chrome.scripting._registered.size).toBe(2);
  });

  it("should register an allowlisted origin added from Options", async () => {
    const other = "https://api.other.test";
    await chrome.permissions.request({ origins: [`${other}/*`] });
    const r = await send({ type: "tt:addOrigin", origin: `${other}/some/path` });
    expect(r).toMatchObject({ ok: true, hostGranted: true });
    const patterns = [...chrome.scripting._registered.values()].map((s) => s.matches[0]);
    expect(patterns).toContain(`${other}/*`);
  });

  it("should report grants per origin in the Options listing", async () => {
    const { origins } = await send({ type: "tt:listOrigins" });
    expect(origins.find((o) => o.origin === ORIGIN)).toMatchObject({ hostGranted: true, registered: true });
  });

  it("should hand back site access when an origin is forgotten", async () => {
    await send({ type: "tt:forget", origin: ORIGIN });
    expect(await inject.hasHostPermission(ORIGIN)).toBe(false);
    const patterns = [...chrome.scripting._registered.values()].map((s) => s.matches[0]);
    expect(patterns).not.toContain(PATTERN);
  });

  it("should revoke on request", async () => {
    const other = "https://api.other.test";
    expect(await send({ type: "tt:revokeHost", origin: other })).toMatchObject({ ok: true, removed: true });
    expect(await inject.hasHostPermission(other)).toBe(false);
    expect(chrome.scripting._registered.size).toBe(0);
  });

  it("should re-sync when a permission is revoked outside our UI", async () => {
    await chrome.permissions.request({ origins: [PATTERN] });
    await send({ type: "tt:setEnabled", origin: ORIGIN, enabled: true });
    expect(chrome.scripting._registered.size).toBe(2);
    // chrome://extensions → uncheck the site. The onRemoved listener fires.
    await chrome.permissions.remove({ origins: [PATTERN] });
    await flush();
    expect(chrome.scripting._registered.size).toBe(0);
    const p = await send({ type: "tt:panelData", tabId: 1 });
    expect(p.policy.enabled).toBe(true);            // still enabled…
    expect(p.capture.hostGranted).toBe(false);      // …but visibly not capturing
  });
});

// ---------------------------------------------------------------------------
describe("worker: Deep Capture availability", () => {
  it("should refuse Tier-2 in a build with no debugger permission", async () => {
    vi.stubGlobal("navigator", { storage: {
      persist: vi.fn().mockResolvedValue(true),
      persisted: vi.fn().mockResolvedValue(true),
      estimate: vi.fn().mockResolvedValue({ usage: 1, quota: 2 }),
    } });
    const chrome = makeChrome({ tabs: [{ id: 1, url: `${ORIGIN}/p` }], noDebugger: true, grantAll: true });
    vi.stubGlobal("chrome", chrome);
    vi.resetModules();
    await import("../../extension/src/background.js");

    const r = await chrome.dispatchMessage({ type: "tt:setTier2", origin: ORIGIN, enabled: true });
    expect(r.error).toMatch(/Telltale Deep build/);
    const state = await chrome.dispatchMessage({ type: "tt:captureState", origin: ORIGIN });
    expect(state.deepCaptureAvailable).toBe(false);
  });
});
