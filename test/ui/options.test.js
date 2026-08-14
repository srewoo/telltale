import { describe, it, expect, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const MODULE = "../../extension/ui/options.js";

const ORIGINS = [
  { origin: "https://prod.example.com", enabled: true, denied: false, redaction: "shapes", env: "prod", endpoints: 4, hostGranted: true, registered: true },
  { origin: "https://staging.example.com", enabled: false, denied: false, redaction: "values", env: "staging", endpoints: 2, hostGranted: true, registered: false },
];

function chromeWith(responder, calls, storage) {
  return makeChrome({
    storage: storage || { redactDefault: "shapes", notifyFloor: "high", ttPresence: 0.9, ttMinObs: 10 },
    respond: (msg) => { calls && calls.push(msg); return responder(msg); },
  });
}

const defaultResponder = (msg) => {
  if (msg.type === "tt:listOrigins") return { origins: ORIGINS };
  if (msg.type === "tt:envDiff") return {
    matched: [{ label: "GET /users", divergences: [{ path: "$.email", kind: "type_mismatch", a: "string", b: "integer" }] }],
    onlyA: [{ label: "GET /onlyA" }],
    onlyB: [],
  };
  return { ok: true };
};

describe("options initial load", () => {
  it("should hydrate global settings from storage", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });

    expect(document.getElementById("redactDefault").value).toBe("shapes");
    expect(document.getElementById("notifyFloor").value).toBe("high");
    expect(document.getElementById("presence").value).toBe("90");
    expect(document.getElementById("minObs").value).toBe("10");
  });

  it("should list known origins with state + env", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });
    const list = document.getElementById("originList");
    expect(list.textContent).toContain("prod.example.com");
    expect(list.textContent).toContain("capturing");
    expect(list.textContent).toContain("staging.example.com");
    expect(document.querySelectorAll("#envA option").length).toBe(2);
  });

  it("should show the empty state when no origins exist", async () => {
    const chrome = chromeWith((m) => (m.type === "tt:listOrigins" ? { origins: [] } : { ok: true }), []);
    await mount({ html: "options.html", module: MODULE, chrome });
    expect(document.getElementById("originList").textContent).toContain("No origins yet");
  });
});

describe("options global controls", () => {
  it("should persist a changed presence threshold (clamped)", async () => {
    const calls = [];
    const chrome = chromeWith(defaultResponder, calls);
    await mount({ html: "options.html", module: MODULE, chrome });

    const presence = document.getElementById("presence");
    presence.value = "200"; // out of range → clamp to 100
    presence.onchange({ target: presence });
    await settle();
    const m = calls.find((c) => c.type === "tt:setThresholds" && c.presence != null);
    expect(m.presence).toBe(1);
    expect(presence.value).toBe("100");
  });

  it("should persist minObs", async () => {
    const calls = [];
    const chrome = chromeWith(defaultResponder, calls);
    await mount({ html: "options.html", module: MODULE, chrome });
    const minObs = document.getElementById("minObs");
    minObs.value = "1"; // clamp to 3
    minObs.onchange({ target: minObs });
    await settle();
    expect(calls.find((c) => c.type === "tt:setThresholds" && c.minObs === 3)).toBeDefined();
  });

  it("should toggle the theme and the PII switch, persisting both", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });
    await document.getElementById("theme").onclick();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ ttTheme: "dark" });
    document.getElementById("piiSw").onclick();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ pii: true });
  });

  it("should persist redaction default and notify floor changes", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });
    const rd = document.getElementById("redactDefault");
    rd.value = "values"; rd.onchange({ target: rd });
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ redactDefault: "values" });
    const nf = document.getElementById("notifyFloor");
    nf.value = "off"; nf.onchange({ target: nf });
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ notifyFloor: "off" });
  });

  it("should add an origin to the allowlist", async () => {
    const calls = [];
    const chrome = chromeWith(defaultResponder, calls);
    await mount({ html: "options.html", module: MODULE, chrome });
    document.getElementById("addOrigin").value = "https://new.example.com";
    await document.getElementById("addBtn").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:addOrigin" && c.origin === "https://new.example.com")).toBeDefined();
  });
});

describe("per-origin row controls", () => {
  it("should pause/resume, block and forget an origin", async () => {
    const calls = [];
    const chrome = chromeWith(defaultResponder, calls);
    await mount({ html: "options.html", module: MODULE, chrome });

    const row = document.querySelector("#originList .opt-row");
    await row.querySelector(".tog").onclick();
    await row.querySelector(".block").onclick();
    await row.querySelector(".forget").onclick();
    row.querySelector(".env").onchange({ target: { value: "dev" } });
    await settle();

    expect(calls.some((c) => c.type === "tt:setEnabled")).toBe(true);
    expect(calls.some((c) => c.type === "tt:setBlocked")).toBe(true);
    expect(calls.some((c) => c.type === "tt:forget")).toBe(true);
    expect(calls.some((c) => c.type === "tt:setEnv" && c.env === "dev")).toBe(true);
  });
});

describe("compare environments (F13)", () => {
  it("should render divergences + only-in-one rows", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });

    document.getElementById("envA").value = "https://prod.example.com";
    document.getElementById("envB").value = "https://staging.example.com";
    await document.getElementById("cmpBtn").onclick();
    await settle();

    const res = document.getElementById("envResult");
    expect(res.textContent).toContain("type mismatch");
    expect(res.textContent).toContain("only in A");
  });

  it("should require two distinct origins", async () => {
    const chrome = chromeWith(defaultResponder, []);
    await mount({ html: "options.html", module: MODULE, chrome });
    document.getElementById("envA").value = "https://prod.example.com";
    document.getElementById("envB").value = "https://prod.example.com";
    await document.getElementById("cmpBtn").onclick();
    await settle();
    expect(document.getElementById("envResult").textContent).toContain("Pick two different origins");
  });
});
