// The host-permission prompt can only be issued from a user gesture, so it lives
// in the UI. These tests hold that contract: every path that enables an origin
// asks first, handles a refusal honestly, and never claims to be capturing when
// it isn't.
import { describe, it, expect, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const POPUP = "../../extension/ui/popup.js";
const PANEL = "../../extension/ui/sidepanel.js";
const OPTIONS = "../../extension/ui/options.js";
const ORIGIN = "https://app.example.com";
const $ = (id) => document.getElementById(id);
const click = async (el) => { el.click(); await settle(4); };

function state(over = {}) {
  return {
    origin: ORIGIN,
    policy: { enabled: false, redaction: "shapes", tier2: false },
    capture: { hostGranted: false, registered: false, deepCaptureAvailable: false },
    tier2Attached: false,
    endpoints: [],
    drifts: [],
    spec: null,
    stats: { endpoints: 0, samples: 0, persisted: true, quota: { usage: 0 }, baselines: 0,
      health: { level: "ok", ratio: 0 }, eviction: { lost: false } },
    ...over,
  };
}

function chromeFor(getState, calls, opts = {}) {
  return makeChrome({
    tabs: [{ id: 1, url: `${ORIGIN}/x` }],
    respond: (msg) => {
      calls && calls.push(msg);
      if (msg.type === "tt:panelData") return getState();
      if (msg.type === "tt:setEnabled") return { ok: true, hostGranted: true, needsReload: !!msg.enabled };
      if (msg.type === "tt:setTier2") return opts.tier2Error ? { error: opts.tier2Error } : { ok: true };
      if (msg.type === "tt:listOrigins") return { origins: opts.origins || [] };
      if (msg.type === "tt:getDiscriminators") return { list: [] };
      if (msg.type === "tt:storageHealth") return { usage: 1, quota: 100, ratio: 0.01, level: "ok", eviction: { lost: false } };
      if (msg.type === "tt:export") return { code: "" };
      return { ok: true };
    },
    ...opts,
  });
}

// ---------------------------------------------------------------------------
describe("popup: enabling asks for site access", () => {
  it("should request only this origin's pattern, then enable", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls);
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("enableSw"));
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: [`${ORIGIN}/*`] });
    expect(calls.some((c) => c.type === "tt:syncInjection")).toBe(true);
    expect(calls.find((c) => c.type === "tt:setEnabled")).toMatchObject({ enabled: true });
  });

  it("should not enable when the user declines", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls, { denyRequests: true });
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("enableSw"));
    expect(calls.some((c) => c.type === "tt:setEnabled")).toBe(false);
    expect($("pulse").textContent).toContain("Site access declined");
  });

  it("should skip the prompt when access is already granted", async () => {
    const chrome = chromeFor(() => state({ capture: { hostGranted: true, registered: true, deepCaptureAvailable: false } }));
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("enableSw"));
    expect(chrome.permissions.request).not.toHaveBeenCalled();
  });

  it("should offer a reload rather than silently reloading the user's page", async () => {
    const chrome = chromeFor(() => state());
    await mount({ html: "popup.html", module: POPUP, chrome });
    expect($("reload").hidden).toBe(true);
    await click($("enableSw"));
    expect($("reload").hidden).toBe(false);
    expect(chrome.tabs.reload).toBeUndefined();               // not called on our own
  });

  it("should reload on request", async () => {
    const chrome = chromeFor(() => state());
    chrome.tabs.reload = vi.fn();
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("enableSw"));
    await click($("reload").querySelector("button"));
    expect(chrome.tabs.reload).toHaveBeenCalledWith(1);
  });

  it("should call out an enabled origin whose access was revoked", async () => {
    const chrome = chromeFor(() => state({ policy: { enabled: true, redaction: "shapes", tier2: false } }));
    await mount({ html: "popup.html", module: POPUP, chrome });
    expect($("pauseLbl").textContent).toBe("Site access needed");
    expect($("pulse").textContent).toContain("revoked");
  });
});

describe("popup: Deep Capture in the standard build", () => {
  it("should explain the separate build instead of failing", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls);
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("tier2Sw"));
    expect(calls.some((c) => c.type === "tt:setTier2")).toBe(false);
    expect($("tier2Note").textContent).toContain("Telltale Deep");
  });

  it("should work normally in the deep build", async () => {
    const calls = [];
    const chrome = chromeFor(() => state({ capture: { hostGranted: true, registered: true, deepCaptureAvailable: true } }), calls);
    await mount({ html: "popup.html", module: POPUP, chrome });
    await click($("tier2Sw"));
    expect(calls.some((c) => c.type === "tt:setTier2" && c.enabled === true)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("side panel: enabling asks for site access", () => {
  const mountPanel = (getState, calls, opts) =>
    mount({ html: "sidepanel.html", module: PANEL, chrome: chromeFor(getState, calls, opts), search: "?tabId=1" });

  it("should prompt from the empty-state watch button", async () => {
    const calls = [];
    await mountPanel(() => state(), calls);
    await click($("watchBtn"));
    expect(calls.some((c) => c.type === "tt:syncInjection")).toBe(true);
    expect(calls.find((c) => c.type === "tt:setEnabled")).toMatchObject({ enabled: true });
    expect($("toastMsg").textContent).toContain("Reload this tab");
  });

  it("should report a refusal and change nothing", async () => {
    const calls = [];
    await mountPanel(() => state(), calls, { denyRequests: true });
    await click($("watchBtn"));
    expect(calls.some((c) => c.type === "tt:setEnabled")).toBe(false);
    expect($("toastMsg").textContent).toContain("Site access declined");
  });

  it("should warn when an enabled origin has lost its grant, and offer to fix it", async () => {
    const calls = [];
    await mountPanel(() => state({
      policy: { enabled: true, redaction: "shapes", tier2: false },
      endpoints: [{ id: "s1", label: "GET /a", kind: "rest", method: "GET", path: "/a", observations: 12, lastSeen: 1, confidence: 90, status: "ready" }],
    }), calls);
    const warns = [...document.querySelectorAll("#view-endpoints .cap-warn")];
    const revoked = warns.find((w) => w.textContent.includes("revoked"));
    expect(revoked).toBeDefined();
    await click(revoked);
    expect(calls.some((c) => c.type === "tt:setEnabled")).toBe(true);
  });

  it("should describe Deep Capture as a separate build in the standard build", async () => {
    const calls = [];
    await mountPanel(() => state({ endpoints: [{ id: "s1", label: "GET /a", kind: "rest", method: "GET", path: "/a", observations: 12, lastSeen: 1, confidence: 90, status: "ready" }] }), calls);
    const nudge = [...document.querySelectorAll("#view-endpoints .cap-warn")]
      .find((w) => w.textContent.includes("Deep Capture"));
    expect(nudge.textContent).toContain("Telltale Deep build");
    nudge.click();                                        // inert, not broken
    await settle();
    expect(calls.some((c) => c.type === "tt:setTier2")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("options: allowlist asks for site access", () => {
  const mountOptions = (calls, opts) =>
    mount({ html: "options.html", module: OPTIONS, chrome: chromeFor(() => state(), calls, opts) });

  it("should validate the origin before prompting", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls);
    await mount({ html: "options.html", module: OPTIONS, chrome });
    $("addOrigin").value = "not a url";
    await click($("addBtn"));
    expect(chrome.permissions.request).not.toHaveBeenCalled();
    expect($("addWarn").textContent).toContain("full origin");
  });

  it("should request the origin, add it, and tell the user a reload is needed", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls);
    await mount({ html: "options.html", module: OPTIONS, chrome });
    $("addOrigin").value = "https://api.example.com/v1/users";
    await click($("addBtn"));
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://api.example.com/*"] });
    expect(calls.find((c) => c.type === "tt:addOrigin")).toMatchObject({ origin: "https://api.example.com" });
    expect($("addWarn").textContent).toContain("Reload any open tab");
  });

  it("should not add an origin whose access was declined", async () => {
    const calls = [];
    await mountOptions(calls, { denyRequests: true });
    $("addOrigin").value = "https://api.example.com";
    await click($("addBtn"));
    expect(calls.some((c) => c.type === "tt:addOrigin")).toBe(false);
    expect($("addWarn").textContent).toContain("declined");
  });

  it("should show 'access revoked' rather than 'capturing' for an inert origin", async () => {
    await mountOptions([], { origins: [
      { origin: "https://a.test", enabled: true, denied: false, redaction: "shapes", env: "prod", endpoints: 3, hostGranted: false, registered: false },
      { origin: "https://b.test", enabled: true, denied: false, redaction: "shapes", env: "prod", endpoints: 3, hostGranted: true, registered: true },
    ] });
    const rows = [...document.querySelectorAll("#originList .opt-row")];
    expect(rows[0].textContent).toContain("access revoked");
    expect(rows[0].textContent).not.toContain("capturing");
    expect(rows[1].textContent).toContain("capturing");
  });

  it("should prompt when resuming an origin that lost its grant", async () => {
    const calls = [];
    const chrome = chromeFor(() => state(), calls, { origins: [
      { origin: "https://a.test", enabled: false, denied: false, redaction: "shapes", env: "prod", endpoints: 3, hostGranted: false, registered: false },
    ] });
    await mount({ html: "options.html", module: OPTIONS, chrome });
    await click(document.querySelector("#originList .tog"));
    expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://a.test/*"] });
    expect(calls.some((c) => c.type === "tt:setEnabled")).toBe(true);
  });
});
