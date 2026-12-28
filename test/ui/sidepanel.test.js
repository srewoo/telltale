import { describe, it, expect, vi } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const MODULE = "../../extension/ui/sidepanel.js";

function panelState(over = {}) {
  return {
    origin: "https://app.example.com",
    policy: { enabled: true, redaction: "shapes", tier2: false },
    capture: { hostGranted: true, registered: true, deepCaptureAvailable: true },
    tier2Attached: false,
    endpoints: [
      { id: "sig1", label: "GET /users/{id}", kind: "rest", method: "GET", path: "/users/{id}", observations: 12, lastSeen: 200, confidence: 90, status: "ready" },
      { id: "sig2", label: "GET /items", kind: "rest", method: "GET", path: "/items", observations: 6, lastSeen: 150, confidence: 40, status: "building" },
      { id: "sig3", label: "GET /rare", kind: "rest", method: "GET", path: "/rare", observations: 1, lastSeen: 100, confidence: 8, status: "rare" },
    ],
    drifts: [
      { id: 1, signatureId: "sig1", label: "GET /users/{id}", type: "type_changed", severity: "high", path: "$.id", before: "integer", after: "string", confidence: 95, seen: 12, ts: 1700000000000, acknowledged: false },
    ],
    stats: { endpoints: 3, samples: 30, persisted: true, quota: { usage: 2048 } },
    ...over,
  };
}

function chromeWith(state, calls) {
  return makeChrome({
    tabs: [{ id: 1, url: "https://app.example.com/x" }],
    respond: (msg) => {
      calls && calls.push(msg);
      if (msg.type === "tt:panelData") return state();
      if (msg.type === "tt:export") return { code: "export interface Users { id: number }" };
      if (msg.type === "tt:timeline") return { events: [{ ts: 1, kind: "learned", text: "endpoint first learned" }, { ts: 2, kind: "field_added", text: "id: integer" }], label: "GET /users/{id}" };
      if (msg.type === "tt:exportBulk") return { code: "openapi: 3.1.0" };
      return { ok: true };
    },
  });
}

const mountPanel = (state, calls) =>
  mount({ html: "sidepanel.html", module: MODULE, chrome: chromeWith(state, calls), search: "?tabId=1" });

describe("sidepanel endpoints view", () => {
  it("should render the endpoint list and learning progress", async () => {
    await mountPanel(() => panelState());
    expect(document.getElementById("epCount").textContent).toBe("3");
    const v = document.getElementById("view-endpoints");
    expect(v.textContent).toContain("/users/{id}");
    expect(v.textContent).toContain("Learning this app's API");
    expect(v.textContent).toContain("building confidence");
    expect(v.textContent).toContain("seen too rarely to monitor");
  });

  it("should show a deep-capture nudge when tier2 is off", async () => {
    await mountPanel(() => panelState());
    expect(document.getElementById("view-endpoints").textContent).toContain("Deep Capture");
  });

  it("should show the uncaptured-request count in the nudge (F1)", async () => {
    await mountPanel(() => panelState({ stats: { endpoints: 3, samples: 30, persisted: true, quota: { usage: 2048 }, uncaptured: 4 } }));
    const warn = document.querySelector("#view-endpoints .cap-warn");
    expect(warn.textContent).toContain("4 requests not captured");
  });

  it("should show deep-capture active when tier2 is attached", async () => {
    await mountPanel(() => panelState({ policy: { enabled: true, redaction: "shapes", tier2: true }, tier2Attached: true }));
    expect(document.getElementById("view-endpoints").textContent).toContain("Deep capture active");
  });

  it("should show the drift badge with the open count", async () => {
    await mountPanel(() => panelState());
    const badge = document.getElementById("driftBadge");
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe("1");
  });
});

describe("sidepanel drift feed + diff hero", () => {
  it("should render an open drift card", async () => {
    await mountPanel(() => panelState());
    const v = document.getElementById("view-drift");
    expect(v.textContent).toContain("type changed");
    expect(v.textContent).toContain("integer → string");
  });

  it("should open the diff hero with before/after when a card is clicked", async () => {
    await mountPanel(() => panelState());
    document.querySelector("#view-drift .drift").onclick();
    await settle();
    const diff = document.getElementById("view-diff");
    expect(diff.classList.contains("active")).toBe(true);
    expect(diff.textContent).toContain("WAS");
    expect(diff.textContent).toContain("NOW");
  });

  it("should copy a drift as Markdown when share is clicked", async () => {
    await mountPanel(() => panelState());
    const ev = { stopPropagation: vi.fn() };
    document.querySelector("#view-drift .share").onclick(ev);
    await settle();
    expect(navigator.clipboard.writeText).toHaveBeenCalled();
    const md = navigator.clipboard.writeText.mock.calls.at(-1)[0];
    expect(md).toContain("API drift");
    expect(md).toContain("integer → string");
  });

  it("should filter the drift feed by priority", async () => {
    const drifts = [
      { id: 1, signatureId: "s", label: "A", type: "type_changed", severity: "high", path: "$.a", before: "i", after: "s", confidence: 9, seen: 9, ts: 1, acknowledged: false },
      { id: 2, signatureId: "s", label: "B", type: "field_disappeared", severity: "high", path: "$.b", before: "s", after: "(absent)", confidence: 9, seen: 9, ts: 2, acknowledged: false },
      { id: 3, signatureId: "s", label: "C", type: "first_null", severity: "medium", path: "$.c", before: "s", after: "null", confidence: 9, seen: 9, ts: 3, acknowledged: false },
      { id: 4, signatureId: "s", label: "D", type: "new_field", severity: "low", path: "$.d", before: "(absent)", after: "string", confidence: 0, seen: 0, ts: 4, acknowledged: false },
    ];
    await mountPanel(() => panelState({ drifts }));

    const seg = document.querySelector("#view-drift .seg");
    expect(seg.textContent).toContain("All 4");
    expect(seg.textContent).toContain("▲ 2");
    expect(seg.textContent).toContain("◆ 1");
    expect(document.querySelectorAll("#view-drift .drift").length).toBe(4);

    seg.querySelector('[data-sev="high"]').onclick();
    await settle();
    expect(document.querySelectorAll("#view-drift .drift").length).toBe(2);
    expect(document.querySelectorAll("#view-drift .drift.sev-high").length).toBe(2);

    document.querySelector('#view-drift [data-sev="medium"]').onclick();
    await settle();
    expect(document.querySelectorAll("#view-drift .drift").length).toBe(1);
    expect(document.querySelector("#view-drift .drift").classList.contains("sev-medium")).toBe(true);
  });

  it("should show an empty-filter note when no drift matches the chosen priority", async () => {
    const drifts = [
      { id: 1, signatureId: "s", label: "A", type: "type_changed", severity: "high", path: "$.a", before: "i", after: "s", confidence: 9, seen: 9, ts: 1, acknowledged: false },
    ];
    await mountPanel(() => panelState({ drifts }));
    document.querySelector('#view-drift [data-sev="low"]').onclick();
    await settle();
    expect(document.getElementById("view-drift").textContent).toContain("No low-severity drift");
    // "Show all" restores the full feed
    document.getElementById("clearFilter").onclick();
    await settle();
    expect(document.querySelectorAll("#view-drift .drift").length).toBe(1);
  });

  it("should mark a drift as noise", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    const ev = { stopPropagation: vi.fn() };
    document.querySelector("#view-drift .noise").onclick(ev);
    await settle();
    expect(calls.find((c) => c.type === "tt:markNoise")).toBeDefined();
  });
});

describe("sidepanel export view", () => {
  it("should open export and load the generated TypeScript", async () => {
    await mountPanel(() => panelState());
    document.querySelector("#view-endpoints .ep-row").onclick();
    await settle();
    const ex = document.getElementById("view-export");
    expect(ex.classList.contains("active")).toBe(true);
    expect(document.getElementById("exportcode").textContent).toContain("export interface Users");
  });

  it("should copy the exported code to the clipboard", async () => {
    await mountPanel(() => panelState());
    document.querySelector("#view-endpoints .ep-row").onclick();
    await settle();
    await document.getElementById("copyBtn").onclick();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining("export interface"));
  });

  it("should apply per-endpoint sensitivity thresholds", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector("#view-endpoints .ep-row").onclick();
    await settle();
    document.querySelector("#view-export #sPres").value = "80";
    document.querySelector("#view-export #sMin").value = "5";
    await document.querySelector("#view-export #sApply").onclick();
    await settle();
    const m = calls.find((c) => c.type === "tt:setSigThresholds");
    expect(m).toMatchObject({ presence: 0.8, minObs: 5 });
  });

  it("should open the timeline for an endpoint", async () => {
    await mountPanel(() => panelState());
    document.querySelector("#view-endpoints .ep-row").onclick();
    await settle();
    await document.getElementById("tlBtn").onclick();
    await settle();
    expect(document.getElementById("view-diff").textContent).toContain("endpoint first learned");
  });
});

describe("sidepanel stores (transparency)", () => {
  it("should render the stores view rows", async () => {
    await mountPanel(() => panelState());
    // switch to stores tab
    document.querySelector('.tab[data-view="stores"]').onclick();
    await settle();
    const v = document.getElementById("view-stores");
    expect(v.textContent).toContain("What Telltale stores");
    expect(v.textContent).toContain("shapes-only");
    expect(v.textContent).toContain("Forget this origin");
  });

  it("should trigger a bulk OpenAPI export", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('.tab[data-view="stores"]').onclick();
    await settle();
    // first action button is "All as OpenAPI"
    await document.querySelector("#view-stores .btn").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:exportBulk")).toBeDefined();
  });

  it("should forget the origin", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('.tab[data-view="stores"]').onclick();
    await settle();
    await document.querySelector("#view-stores .danger").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:forget")).toBeDefined();
  });
});

describe("sidepanel diff-hero actions + downloads", () => {
  const openHero = async (calls) => {
    await mountPanel(() => panelState(), calls);
    document.querySelector("#view-drift .drift").onclick();
    await settle();
  };

  it("should mark the field volatile from the diff hero", async () => {
    const calls = [];
    await openHero(calls);
    await document.getElementById("dVol").click();
    await settle();
    expect(calls.find((c) => c.type === "tt:setVolatile" && c.mode === "volatile")).toBeDefined();
    expect(calls.find((c) => c.type === "tt:markNoise")).toBeDefined();
  });

  it("should jump to export from the diff hero", async () => {
    await openHero([]);
    document.getElementById("dExport").onclick();
    await settle();
    expect(document.getElementById("view-export").classList.contains("active")).toBe(true);
  });

  it("should mark noise from the diff hero and return to the feed", async () => {
    const calls = [];
    await openHero(calls);
    document.getElementById("dNoise").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:markNoise")).toBeDefined();
    expect(document.getElementById("view-drift").classList.contains("active")).toBe(true);
  });

  it("should download the exported type", async () => {
    await mountPanel(() => panelState());
    document.querySelector("#view-endpoints .ep-row").onclick();
    await settle();
    await document.getElementById("dlBtn").onclick();
    expect(URL.createObjectURL).toHaveBeenCalled();
  });

  it("should acknowledge all drifts via Clear all", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector("#view-drift .btn.sm").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:acknowledge")).toBeDefined();
  });

  it("should enable deep capture from the nudge", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector("#view-endpoints .cap-warn").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:setTier2" && c.enabled === true)).toBeDefined();
  });

  it("should undo a mark-as-noise via the toast", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector("#view-drift .noise").onclick({ stopPropagation() {} });
    await settle();
    await document.getElementById("toastUndo").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:unmarkNoise")).toBeDefined();
  });

  it("should export a backup and the whole origin as a TS module", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('.tab[data-view="stores"]').onclick();
    await settle();
    const btns = document.querySelectorAll("#view-stores .btn");
    await btns[1].onclick(); // All as TS module
    await document.querySelector("#view-stores .btn:nth-child(3)")?.onclick?.();
    await settle();
    expect(calls.find((c) => c.type === "tt:exportBulk" && c.format === "ts")).toBeDefined();
  });

  it("should open and persist storage from the eviction banner", async () => {
    await mountPanel(() => panelState({ stats: { endpoints: 3, samples: 30, persisted: false, quota: {} } }));
    await document.getElementById("persistBtn").onclick();
    expect(navigator.storage.persist).toHaveBeenCalled();
  });
});

describe("sidepanel header + empty states", () => {
  it("should render the empty/no-origin state", async () => {
    await mountPanel(() => ({ origin: null }));
    expect(document.getElementById("originName").textContent).toBe("—");
    expect(document.getElementById("view-empty").classList.contains("active")).toBe(true);
  });

  it("should toggle capture from the pause button", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    await document.getElementById("pause").onclick();
    await settle();
    expect(calls.find((c) => c.type === "tt:setEnabled" && c.enabled === false)).toBeDefined();
  });

  it("should re-render when the worker broadcasts tt:update for this origin", async () => {
    await mountPanel(() => panelState());
    await globalThis.chrome.runtime.onMessage._emit({ type: "tt:update", origin: "https://app.example.com" });
    await settle();
    // still consistent after refresh
    expect(document.getElementById("epCount").textContent).toBe("3");
  });
});
