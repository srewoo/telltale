// Worker start-up, tab lifecycle, and where the panel is hosted.
import "fake-indexeddb/auto";
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import * as db from "../../extension/src/lib/db.js";
import { openPanel, preparePanel } from "../../extension/src/lib/panel-host.js";

const DEEP = "https://deep.example.com", PLAIN = "https://plain.example.com";
let chrome, send;

beforeAll(async () => {
  vi.stubGlobal("navigator", { storage: { persist: async () => true, persisted: async () => false, estimate: async () => ({}) } });
  chrome = makeChrome({ grantAll: true, tabs: [{ id: 1, url: `${DEEP}/` }, { id: 2, url: `${PLAIN}/` }, { id: 3, url: "chrome://settings/" }],
    storage: { ttPresence: 0.8, ttMinObs: 5, ttDiscriminators: ["kind"], ttSentinel: { endpoints: 4, ts: 1 }, ttAutoBackup: false } });
  vi.stubGlobal("chrome", chrome);
  await db.put("origins", { origin: DEEP, enabled: true, tier2: true, redaction: "shapes" });
  await db.put("origins", { origin: PLAIN, enabled: true, redaction: "shapes" });
  await import("../../extension/src/background.js");
  send = chrome.dispatchMessage;
});

describe("start-up", () => {
  it("should register every listener synchronously, as an ephemeral worker must", () => {
    for (const hub of [chrome.runtime.onMessage, chrome.runtime.onStartup, chrome.runtime.onInstalled, chrome.tabs.onUpdated, chrome.debugger.onEvent]) {
      expect(hub._listeners).toHaveLength(1);
    }
  });
  it("should restore thresholds, capture scripts and debugger sessions, and report lost data", async () => {
    await chrome.runtime.onInstalled._emit();
    expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({ openPanelOnActionClick: false });
    expect(await send({ type: "tt:setThresholds" })).toMatchObject({ presence: 0.8, minObs: 5 });
    expect(await send({ type: "tt:getDiscriminators" })).toEqual({ list: ["kind"] });
    expect(chrome.scripting._registered.size).toBe(4);
    expect(chrome.debugger.attach.mock.calls.map((c) => c[0].tabId)).toEqual([1]);
    expect(chrome.notifications.create.mock.calls[0][0].message).toMatch(/4 endpoints.*No backup/);
  });
  it("should survive storage being unavailable while syncing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    chrome.scripting.getRegisteredContentScripts.mockRejectedValueOnce(new Error("x"));
    await chrome.runtime.onStartup._emit();
    expect(chrome.scripting._registered.size).toBe(4);
    log.mockRestore();
  });
});

describe("tabs", () => {
  it("should bind a panel to website tabs only", async () => {
    await chrome.tabs.onActivated._emit({ tabId: 2 });
    expect(chrome.sidePanel.setOptions).toHaveBeenLastCalledWith({ tabId: 2, path: "ui/sidepanel.html?tabId=2", enabled: true });
    await chrome.tabs.onActivated._emit({ tabId: 3 });
    expect(chrome.sidePanel.setOptions).toHaveBeenLastCalledWith({ tabId: 3, enabled: false });
    await chrome.tabs.onActivated._emit({ tabId: 404 });
  });
  it("should attach and detach the debugger as a tab moves between sites", async () => {
    const at = (url) => chrome.tabs.onUpdated._emit(2, { url }, { url });
    await at(`${DEEP}/x`);
    expect((await send({ type: "tt:panelData", tabId: 1 })).tier2Attached).toBe(true);
    chrome.debugger.detach.mockClear();
    await chrome.tabs.onUpdated._emit(2, { title: "irrelevant" }, { url: `${PLAIN}/` });
    expect(chrome.debugger.detach).not.toHaveBeenCalled();
    await at(`${PLAIN}/x`);
    expect(chrome.debugger.detach.mock.calls[0][0]).toEqual({ tabId: 2 });
    await chrome.tabs.onRemoved._emit(1);
    expect((await send({ type: "tt:panelData", tabId: 1 })).tier2Attached).toBe(false);
  });
  it("should have nothing to show for a browser page", async () => expect(await send({ type: "tt:panelData", tabId: 3 })).toEqual({ origin: null }));
});

describe("handlers that validate input", () => {
  it.each([
    [{ type: "tt:setRedaction", origin: PLAIN, redaction: "everything" }, /bad redaction/],
    [{ type: "tt:addOrigin", origin: "file:///etc" }, /bad origin/],
    [{ type: "tt:setSigThresholds", signatureId: "nope" }, /unknown endpoint/],
    [{ type: "tt:pinSpecBaselines", origin: PLAIN }, /no spec/],
    [{ type: "tt:specReport", origin: PLAIN }, /no spec/],
    [{ type: "tt:baselineDiff", signatureId: "nope" }, /no baseline/],
    [{ type: "tt:restoreBackup", which: "prev" }, /no backup/],
  ])("%j", async (msg, error) => expect((await send(msg)).error).toMatch(error));
  it("should return a clean error, and log, when a handler throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await send({ type: "tt:importSpec", origin: PLAIN, text: "{oops" })).error).toMatch(/not valid JSON/);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
  it("should mark fields inside list roots volatile", async () => {
    const node = { types: { object: 1 }, seen: 1, children: { a: { types: { string: 1 }, seen: 1 } } };
    await db.put("signatures", { id: "s", origin: PLAIN, label: "x", schema: { observations: 1, root: { types: { array: 1 }, seen: 1, element: node } } });
    expect(await send({ type: "tt:setVolatile", signatureId: "s", path: "$[].a", mode: "volatile" })).toEqual({ ok: true });
    expect((await db.get("signatures", "s")).schema.root.element.children.a.volatile).toBe(true);
    expect((await send({ type: "tt:setVolatile", signatureId: "s", path: "$.zzz", mode: "volatile" })).error).toMatch(/not found/);
  });
});

describe("panel host", () => {
  const sidebar = { setPanel: vi.fn(async () => {}), open: vi.fn(async () => {}) };
  beforeEach(() => { vi.stubGlobal("chrome", makeChrome()); });
  it("should open the side panel within the click, before any await", () => {
    openPanel(7);
    expect(globalThis.chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 7 });
  });
  it("should use Firefox's sidebar, also synchronously", async () => {
    globalThis.chrome.sidePanel = undefined;
    vi.stubGlobal("browser", { sidebarAction: sidebar });
    openPanel(7);
    expect(sidebar.open).toHaveBeenCalled();
    await preparePanel(8, "https://x.com/");
    expect(sidebar.setPanel).toHaveBeenLastCalledWith({ tabId: 8, panel: "ui/sidepanel.html?tabId=8" });
  });
  it("should explain itself in a browser with neither", async () => {
    globalThis.chrome.sidePanel = undefined;
    vi.stubGlobal("browser", undefined);
    await expect(openPanel(7)).rejects.toThrow(/no side panel/);
  });
});
