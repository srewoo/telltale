import { describe, it, expect, beforeEach, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const MODULE = "../../extension/ui/popup.js";

function panelState(over = {}) {
  return {
    origin: "https://app.example.com",
    policy: { enabled: true, redaction: "shapes", tier2: false },
    capture: { hostGranted: true, registered: true, deepCaptureAvailable: true },
    drifts: [
      { severity: "high", acknowledged: false },
      { severity: "medium", acknowledged: false },
      { severity: "low", acknowledged: true },
    ],
    stats: { endpoints: 5, samples: 120 },
    ...over,
  };
}

function chromeWith(state, calls) {
  return makeChrome({
    tabs: [{ id: 1, url: "https://app.example.com/x" }],
    respond: (msg) => {
      calls && calls.push(msg);
      if (msg.type === "tt:panelData") return state();
      return { ok: true };
    },
  });
}

describe("popup render", () => {
  it("should render origin, drift pulse and meta", async () => {
    let s = panelState();
    const chrome = chromeWith(() => s);
    await mount({ html: "popup.html", module: MODULE, chrome });

    expect(document.getElementById("originName").textContent).toBe("app.example.com");
    expect(document.getElementById("pulse").textContent).toContain("1 high");
    expect(document.getElementById("meta").textContent).toBe("5 endpoints · 120 samples");
    expect(document.getElementById("enableSw").classList.contains("off")).toBe(false);
  });

  it("should show the deep-capture note when tier2 is on", async () => {
    const chrome = chromeWith(() => panelState({ policy: { enabled: true, redaction: "shapes", tier2: true } }));
    await mount({ html: "popup.html", module: MODULE, chrome });
    expect(document.getElementById("tier2Note").style.display).toBe("block");
    expect(document.getElementById("pauseLbl").textContent).toContain("Capturing");
  });

  it("should show all-quiet when there are no open drifts", async () => {
    const chrome = chromeWith(() => panelState({ drifts: [] }));
    await mount({ html: "popup.html", module: MODULE, chrome });
    expect(document.getElementById("pulse").textContent).toContain("All quiet");
  });

  it("should render a no-site state when there is no origin", async () => {
    const chrome = chromeWith(() => ({ origin: null }));
    await mount({ html: "popup.html", module: MODULE, chrome });
    expect(document.getElementById("originName").textContent).toBe("no site");
    expect(document.getElementById("enableSw").classList.contains("off")).toBe(true);
  });
});

describe("popup actions", () => {
  it("should toggle capture via tt:setEnabled", async () => {
    const calls = [];
    const chrome = chromeWith(() => panelState(), calls);
    await mount({ html: "popup.html", module: MODULE, chrome });

    document.getElementById("enableSw").onclick();
    await settle();
    expect(calls.some((m) => m.type === "tt:setEnabled" && m.enabled === false)).toBe(true);
  });

  it("should toggle redaction via tt:setRedaction", async () => {
    const calls = [];
    const chrome = chromeWith(() => panelState(), calls);
    await mount({ html: "popup.html", module: MODULE, chrome });

    document.getElementById("redactSw").onclick();
    await settle();
    const r = calls.find((m) => m.type === "tt:setRedaction");
    expect(r.redaction).toBe("values");
  });

  it("should toggle deep capture via tt:setTier2", async () => {
    const calls = [];
    const chrome = chromeWith(() => panelState(), calls);
    await mount({ html: "popup.html", module: MODULE, chrome });

    document.getElementById("tier2Sw").onclick();
    await settle();
    expect(calls.some((m) => m.type === "tt:setTier2" && m.enabled === true)).toBe(true);
  });

  it("should open the side panel within the gesture", async () => {
    const chrome = chromeWith(() => panelState());
    await mount({ html: "popup.html", module: MODULE, chrome });

    await document.getElementById("openPanel").onclick();
    expect(chrome.sidePanel.setOptions).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 1, path: "ui/sidepanel.html?tabId=1", enabled: true }),
    );
    expect(chrome.sidePanel.open).toHaveBeenCalledWith({ tabId: 1 });
  });

  it("should surface an error if opening the panel fails", async () => {
    const chrome = chromeWith(() => panelState());
    chrome.sidePanel.open = vi.fn().mockRejectedValue(new Error("DevTools open"));
    // window.close is undefined in jsdom; stub it.
    window.close = vi.fn();
    await mount({ html: "popup.html", module: MODULE, chrome });
    await document.getElementById("openPanel").onclick();
    await settle();
    expect(document.getElementById("pulse").textContent).toContain("Couldn't open panel");
  });

  it("should toggle the theme and persist it", async () => {
    const chrome = chromeWith(() => panelState());
    await mount({ html: "popup.html", module: MODULE, chrome });
    await document.getElementById("theme").onclick();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ ttTheme: "dark" });
  });
});
