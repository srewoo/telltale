// Search, accessibility and safe rendering across the UI.
import { describe, it, expect } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const $ = (id) => document.getElementById(id);
const EVIL = '<img src=x onerror=alert(1)>"\'';
const ep = (over) => ({ id: over.label, kind: "rest", method: "GET", path: over.label, statusClass: "2xx", observations: 20, lastSeen: 1, confidence: 90, status: "ready", ...over });
const panelState = (over = {}) => ({
  origin: "https://app.example.com", policy: { enabled: true, redaction: "shapes", tier2: false },
  capture: { hostGranted: true, registered: true, deepCaptureAvailable: false },
  endpoints: [ep({ label: "/users" }), ep({ label: "/orders", method: "POST", pinned: true }), ep({ label: "GET api.x.com/users", path: "/users", id: "e", statusClass: "5xx", status: "rare", host: "api.x.com", latency: 120 })],
  drifts: [], stats: { endpoints: 3, samples: 9, persisted: true, health: { level: "ok" } }, ...over });
const panel = (state = panelState(), answers = {}) => mount({ html: "sidepanel.html", module: "../../extension/ui/sidepanel.js", search: "?tabId=1",
  chrome: makeChrome({ respond: (m) => (m.type === "tt:panelData" ? state : answers[m.type] ?? { ok: true }) }) });
const rows = () => [...document.querySelectorAll("#view-endpoints .ep-row")];
const type = (text) => { $("epSearch").value = text; $("epSearch").oninput(); };

describe("endpoint search", () => {
  it("should filter by path, method, host and status", async () => {
    await panel();
    for (const [q, n] of [["users", 2], ["users api.x", 1], ["ORDERS", 1], ["5xx", 1], ["", 3]]) { type(q); expect(rows()).toHaveLength(n); }
    expect(rows()[2].textContent).toContain("120 ms");
  });
  it("should filter by state and offer a way out of an empty result", async () => {
    await panel();
    $("epShow").value = "pinned"; $("epShow").onchange();
    expect(rows()).toHaveLength(1);
    type("nothing-like-this");
    expect($("view-endpoints").textContent).toContain("No endpoints match");
    $("view-endpoints").querySelector(".note .btn").click();
    expect(rows()).toHaveLength(3);
  });
  it("should keep the query and the cursor when new traffic refreshes the panel", async () => {
    await panel();
    $("epSearch").focus(); type("ord");
    $("epSearch").setSelectionRange(2, 2);
    await globalThis.chrome.runtime.onMessage._emit({ type: "tt:update", origin: "https://app.example.com" });
    await settle();
    expect(document.activeElement.id).toBe("epSearch");
    expect($("epSearch").selectionStart).toBe(2);
    expect(rows()).toHaveLength(1);
    type("");
  });
});

describe("hostile names from an API are shown as text", () => {
  const clean = () => { expect(document.querySelector("img, [onerror]")).toBeNull(); };
  it("in the side panel", async () => {
    const drift = { id: 1, signatureId: "x", label: EVIL, type: "type_changed", severity: "high", path: `$.${EVIL}`, before: EVIL, after: EVIL, seen: 1, ts: 1 };
    await panel(panelState({ endpoints: [ep({ label: EVIL, host: EVIL })], drifts: [drift] }));
    document.querySelector("#view-drift .drift").click();
    clean();
  });
  it("in the options page", async () => {
    const origin = { origin: `https://x.com/${EVIL}`, env: "prod", endpoints: 1, enabled: true, hostGranted: true };
    await mount({ html: "options.html", module: "../../extension/ui/options.js", chrome: makeChrome({ respond: (m) => ({
      "tt:listOrigins": { origins: [origin, { ...origin, origin: "https://y.com" }] },
      "tt:envDiff": { matched: [{ label: EVIL, divergences: [{ path: `$.${EVIL}`, kind: "enum_diff", a: EVIL, b: EVIL }] }], onlyA: [{ label: EVIL }], onlyB: [{ label: EVIL }] },
    }[m.type] ?? { ok: true }) }) });
    await $("cmpBtn").onclick(); await settle();
    clean();
    expect($("envResult").textContent).toContain(EVIL);
  });
});

describe("accessibility", () => {
  const nameOf = (e) => e.getAttribute("aria-label") || (e.getAttribute("aria-labelledby") && $(e.getAttribute("aria-labelledby"))?.textContent) ||
    e.closest("label")?.textContent || e.textContent;
  it.each([["popup.html", "popup.js"], ["options.html", "options.js"], ["sidepanel.html", "sidepanel.js"]])("%s names every control in words", async (html, js) => {
    await mount({ html, module: `../../extension/ui/${js}`, search: "?tabId=1", chrome: makeChrome({ respond: (m) => (m.type === "tt:panelData" ? panelState() : { ok: true }) }) });
    for (const e of document.querySelectorAll("button, input, select")) expect(nameOf(e), e.outerHTML).toMatch(/[a-z]{3}/i);
  });
  it("switches should announce their state", async () => {
    await mount({ html: "popup.html", module: "../../extension/ui/popup.js", chrome: makeChrome({ respond: () => panelState() }) });
    expect($("enableSw").getAttribute("role")).toBe("switch");
    expect($("enableSw").getAttribute("aria-checked")).toBe("true");
    expect($("tier2Sw").getAttribute("aria-checked")).toBe("false");
  });
});

describe("transport findings", () => {
  it("should describe them without offering to ignore a field that isn't one", async () => {
    await panel(panelState({ drifts: [{ id: 1, signatureId: "x", label: "GET /u", type: "latency_spike", severity: "medium", path: "$latency", before: "50 ms", after: "900 ms", seen: 20, ts: 1 }] }));
    expect(document.querySelector("#view-drift .summary").textContent).toContain("slower · 50 ms → 900 ms");
    document.querySelector("#view-drift .drift").click();
    expect($("dVol")).toBeNull();
    expect($("dNoise")).not.toBeNull();
  });
  it("undoing noise should bring the finding back", async () => {
    const sent = [];
    const state = panelState({ drifts: [{ id: 7, signatureId: "x", label: "GET /u", type: "first_null", severity: "medium", path: "$.a", before: "a", after: "null", seen: 20, ts: 1 }] });
    await mount({ html: "sidepanel.html", module: "../../extension/ui/sidepanel.js", search: "?tabId=1", chrome: makeChrome({ respond: (m) => { sent.push(m); return m.type === "tt:panelData" ? state : { ok: true }; } }) });
    document.querySelector(".noise").click(); await settle();
    $("toastUndo").click(); await settle();
    expect(sent.find((m) => m.type === "tt:unmarkNoise")).toMatchObject({ driftId: 7, eventKey: "first_null|$.a" });
  });
});
