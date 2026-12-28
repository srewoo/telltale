// Side-panel surfaces added in v1.1: baseline pin/unpin + baseline diff, spec
// import + conformance report, request-body export, storage banners and
// backup/restore.
import { describe, it, expect } from "vitest";
import { makeChrome } from "../helpers/chrome-mock.js";
import { mount, settle } from "../helpers/dom.js";

const MODULE = "../../extension/ui/sidepanel.js";
const $ = (id) => document.getElementById(id);
const click = async (el) => { el.click(); await settle(4); };

function panelState(over = {}) {
  return {
    origin: "https://app.example.com",
    policy: { enabled: true, redaction: "shapes", tier2: false },
    tier2Attached: false,
    endpoints: [
      { id: "sig1", label: "GET /users/{id}", kind: "rest", method: "GET", path: "/users/{id}",
        observations: 30, lastSeen: 200, confidence: 95, status: "ready", pinned: false, hasRequestSchema: false },
      { id: "sig2", label: "POST /orders", kind: "rest", method: "POST", path: "/orders",
        observations: 20, lastSeen: 190, confidence: 90, status: "ready", pinned: true, hasRequestSchema: true },
      { id: "sig3", label: "GET /search?type=user", kind: "rest", method: "GET", path: "/search", query: "type=user",
        observations: 15, lastSeen: 180, confidence: 88, status: "ready" },
      { id: "sig4", label: "WS ▾ /feed · type:tick", kind: "websocket", method: "WS◂", path: "/feed",
        observations: 40, lastSeen: 170, confidence: 92, status: "ready" },
    ],
    drifts: [],
    spec: null,
    stats: { endpoints: 4, samples: 105, persisted: true, quota: { usage: 2048 }, baselines: 1,
      health: { level: "ok", ratio: 0.1, usage: 2048, quota: 20480, lastBackupAt: 1700000000000 },
      eviction: { lost: false } },
    ...over,
  };
}

function chromeWith(state, calls, extra = {}) {
  return makeChrome({
    tabs: [{ id: 1, url: "https://app.example.com/x" }],
    respond: (msg) => {
      calls && calls.push(msg);
      if (msg.type === "tt:panelData") return state();
      if (msg.type === "tt:export") return { code: msg.which === "request" ? "export interface Req { sku: string }" : "export interface Res { id: number }" };
      if (msg.type === "tt:pinBaseline") return { ok: true, baseline: { source: "pinned", ts: 1, observations: 30 } };
      if (msg.type === "tt:baselineDiff") return {
        label: "POST /orders", source: "pinned", ts: 1700000000000, observations: 20,
        divergences: [{ path: "$.name", kind: "no_longer_reliable", baseline: "100% of responses", current: "20% of responses" }],
        requestDivergences: [{ path: "$.qty", kind: "type_mismatch", baseline: "integer", current: "string" }],
      };
      if (msg.type === "tt:importSpec") return { ok: true, endpoints: 7, warnings: ["GET /ping skipped"], title: "Users API" };
      if (msg.type === "tt:specReport") return {
        title: "Users API", importedAt: 1700000000000,
        matched: [
          { key: "a", label: "GET /users/{param}", signatureId: "sig1", divergences: [
            { path: "$.name", kind: "declared_but_never_seen", spec: "string", observed: "(absent)" }] },
          { key: "b", label: "POST /orders", signatureId: "sig2", divergences: [] },
        ],
        onlyInSpec: [{ key: "c", label: "GET /never" }],
        onlyInTraffic: [{ key: "d", label: "GET /internal", signatureId: "sig9" }],
        skipped: [{ label: "WS ▾ /feed", kind: "websocket" }],
        summary: { declared: 3, observed: 3, conforming: 1, diverging: 1, undocumented: 1, unimplemented: 1 },
      };
      if (msg.type === "tt:makeBackup") return { ok: true, endpoints: 4, slim: false };
      if (msg.type === "tt:restoreBackup") return { ok: true, restored: 4, skipped: 0 };
      if (msg.type === "tt:pinSpecBaselines") return { ok: true, pinned: 2, declared: 3 };
      if (msg.type === "tt:exportSnapshot") return { snapshot: { v: 1, signatures: [] } };
      return { ok: true, ...extra };
    },
  });
}
const mountPanel = (state, calls, extra) =>
  mount({ html: "sidepanel.html", module: MODULE, chrome: chromeWith(state, calls, extra), search: "?tabId=1" });

// ---------------------------------------------------------------------------
describe("endpoint list markers", () => {
  it("should mark a pinned endpoint and one with a request schema", async () => {
    await mountPanel(() => panelState());
    const rows = [...document.querySelectorAll("#view-endpoints .ep-row")];
    const orders = rows.find((r) => r.textContent.includes("/orders"));
    expect(orders.querySelectorAll(".pin")).toHaveLength(2);        // 📌 and ⇢
    const users = rows.find((r) => r.textContent.includes("/users/{id}"));
    expect(users.querySelectorAll(".pin")).toHaveLength(0);
  });

  it("should show the query shape that keys an endpoint", async () => {
    await mountPanel(() => panelState());
    expect($("view-endpoints").textContent).toContain("/search?type=user");
  });

  it("should show a WebSocket endpoint by its label rather than a bare path", async () => {
    await mountPanel(() => panelState());
    expect($("view-endpoints").textContent).toContain("WS ▾ /feed · type:tick");
  });
});

// ---------------------------------------------------------------------------
describe("baselines", () => {
  it("should offer to pin an unpinned endpoint and explain what pinning does", async () => {
    await mountPanel(() => panelState());
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/users/{id}")));
    expect($("pinBtn").textContent).toContain("Pin as baseline");
    expect($("view-export").textContent).toMatch(/freezes today's contract/);
    expect($("bdiffBtn")).toBeNull();
  });

  it("should send tt:pinBaseline and confirm", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/users/{id}")));
    await click($("pinBtn"));
    expect(calls.find((c) => c.type === "tt:pinBaseline")).toMatchObject({ signatureId: "sig1" });
    expect($("toastMsg").textContent).toContain("Baseline pinned from 30 samples");
  });

  it("should offer unpin + baseline diff on a pinned endpoint", async () => {
    await mountPanel(() => panelState());
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    expect($("pinBtn").textContent).toContain("Unpin baseline");
    expect($("bdiffBtn")).not.toBeNull();
    expect($("view-export").textContent).toMatch(/can't become the new normal/);
  });

  it("should send tt:unpinBaseline from a pinned endpoint", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    await click($("pinBtn"));
    expect(calls.some((c) => c.type === "tt:unpinBaseline")).toBe(true);
    expect($("toastMsg").textContent).toContain("Baseline removed");
  });

  it("should render the baseline diff with both directions", async () => {
    await mountPanel(() => panelState());
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    await click($("bdiffBtn"));
    const v = $("view-diff");
    expect(v.textContent).toContain("Baseline diff");
    expect(v.textContent).toContain("no longer reliable");
    expect(v.textContent).toContain("type mismatch");
    expect(v.textContent).toMatch(/Left = approved contract/);
  });

  it("should say so when the learned contract still matches", async () => {
    await mount({ html: "sidepanel.html", module: MODULE, search: "?tabId=1",
      chrome: makeChrome({ tabs: [{ id: 1, url: "https://app.example.com/x" }], respond: (msg) => {
        if (msg.type === "tt:panelData") return panelState();
        if (msg.type === "tt:baselineDiff") return { label: "POST /orders", source: "spec", ts: 1, observations: 5, divergences: [], requestDivergences: [] };
        return { ok: true };
      } }) });
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    await click($("bdiffBtn"));
    expect($("view-diff").textContent).toContain("still matches the approved one");
    expect($("view-diff").textContent).toContain("from imported spec");
  });

  it("should surface a baseline error instead of failing silently", async () => {
    await mount({ html: "sidepanel.html", module: MODULE, search: "?tabId=1",
      chrome: makeChrome({ tabs: [{ id: 1, url: "https://app.example.com/x" }], respond: (msg) => {
        if (msg.type === "tt:panelData") return panelState();
        if (msg.type === "tt:baselineDiff") return { error: "no baseline pinned" };
        return { ok: true };
      } }) });
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    await click($("bdiffBtn"));
    expect($("view-diff").textContent).toContain("no baseline pinned");
  });
});

// ---------------------------------------------------------------------------
describe("drift provenance chips", () => {
  const drift = (over) => ({ id: 1, signatureId: "sig1", label: "GET /users/{id}", type: "field_disappeared",
    severity: "high", path: "$.name", before: "string", after: "(absent)", confidence: 100, seen: 30,
    ts: Date.now(), acknowledged: false, ...over });

  it("should label a baseline violation", async () => {
    await mountPanel(() => panelState({ drifts: [drift({ vs: "baseline", baselineSource: "pinned" })] }));
    expect(document.querySelector("#view-drift .drift .vs").textContent).toBe("vs baseline");
  });

  it("should label a spec violation as such", async () => {
    await mountPanel(() => panelState({ drifts: [drift({ vs: "baseline", baselineSource: "spec" })] }));
    expect(document.querySelector("#view-drift .drift .vs").textContent).toBe("vs spec");
  });

  it("should mark request-side findings and recurrence counts", async () => {
    await mountPanel(() => panelState({ drifts: [drift({ side: "request", count: 7 })] }));
    const chips = [...document.querySelectorAll("#view-drift .drift .vs")].map((c) => c.textContent);
    expect(chips).toEqual(["request", "×7"]);
  });

  it("should show no chips for an ordinary first-time finding", async () => {
    await mountPanel(() => panelState({ drifts: [drift({ count: 1 })] }));
    expect(document.querySelectorAll("#view-drift .drift .vs")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe("request-body export", () => {
  it("should offer a response/request switch only where a request schema exists", async () => {
    await mountPanel(() => panelState());
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/users/{id}")));
    expect($("sideseg")).toBeNull();
    await click($("view-export").querySelector(".back"));
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    expect($("sideseg")).not.toBeNull();
  });

  it("should request the request-body schema when switched", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    await click([...document.querySelectorAll("#view-endpoints .ep-row")].find((r) => r.textContent.includes("/orders")));
    await click($("sideseg").querySelector('[data-k="request"]'));
    expect(calls.filter((c) => c.type === "tt:export").pop()).toMatchObject({ which: "request", format: "ts" });
    expect($("exportcode").textContent).toContain("sku");
  });
});

// ---------------------------------------------------------------------------
describe("spec conformance", () => {
  it("should invite an import when no spec is loaded", async () => {
    await mountPanel(() => panelState());
    document.querySelector('[data-view="stores"]').click();
    await settle();
    expect($("view-stores").textContent).toContain("Import your OpenAPI 3.x or Swagger 2.0");
  });

  it("should import a file, report the count, and open the report", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('[data-view="stores"]').click();
    await settle();
    const input = $("specFile");
    Object.defineProperty(input, "files", { value: [{ text: () => Promise.resolve('{"openapi":"3.1.0"}') }], configurable: true });
    input.onchange({ target: input });
    await settle(6);
    expect(calls.find((c) => c.type === "tt:importSpec")).toBeTruthy();
    expect($("toastMsg").textContent).toContain("Imported 7 declared endpoints");
    expect($("toastMsg").textContent).toContain("1 skipped");
  });

  it("should render every section of the conformance report", async () => {
    await mountPanel(() => panelState({ spec: { title: "Users API", importedAt: Date.now(), endpoints: 3 } }));
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.includes("Conformance report")));
    const t = $("view-spec").textContent;
    expect(t).toContain("1 conforming");
    expect(t).toContain("Spec and traffic disagree");
    expect(t).toContain("declared but never seen");
    expect(t).toContain("In traffic, not in the spec");
    expect(t).toContain("GET /internal");
    expect(t).toContain("In the spec, never observed");
    expect(t).toContain("GET /never");
    expect(t).toContain("1 non-REST endpoint");
  });

  it("should adopt the spec as baselines on request", async () => {
    const calls = [];
    await mountPanel(() => panelState({ spec: { title: "Users API", importedAt: Date.now(), endpoints: 3 } }), calls);
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.includes("Adopt spec")));
    expect(calls.some((c) => c.type === "tt:pinSpecBaselines")).toBe(true);
    expect($("toastMsg").textContent).toContain("approved contract for 2 endpoints");
  });

  it("should allow removing an imported spec", async () => {
    const calls = [];
    await mountPanel(() => panelState({ spec: { title: "Users API", importedAt: Date.now(), endpoints: 3 } }), calls);
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.includes("Remove spec")));
    expect(calls.some((c) => c.type === "tt:forgetSpec")).toBe(true);
  });

  it("should surface an import error rather than pretending it worked", async () => {
    await mount({ html: "sidepanel.html", module: MODULE, search: "?tabId=1",
      chrome: makeChrome({ tabs: [{ id: 1, url: "https://app.example.com/x" }], respond: (msg) => {
        if (msg.type === "tt:panelData") return panelState();
        if (msg.type === "tt:importSpec") return { error: "Swagger 2.0 is not supported" };
        return { ok: true };
      } }) });
    const input = $("specFile");
    Object.defineProperty(input, "files", { value: [{ text: () => Promise.resolve("{}") }], configurable: true });
    input.onchange({ target: input });
    await settle(6);
    expect($("toastMsg").textContent).toContain("Swagger 2.0 is not supported");
  });

  it("should do nothing when the picker is dismissed", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    const input = $("specFile");
    Object.defineProperty(input, "files", { value: [], configurable: true });
    input.onchange({ target: input });
    await settle();
    expect(calls.some((c) => c.type === "tt:importSpec")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe("storage durability surfaces", () => {
  it("should stay quiet when storage is healthy", async () => {
    await mountPanel(() => panelState());
    expect($("bnQuota").classList.contains("show")).toBe(false);
    expect($("bnLost").classList.contains("show")).toBe(false);
  });

  it("should warn as storage fills, and escalate the wording when critical", async () => {
    const stats = (health) => ({ ...panelState().stats, health });
    await mountPanel(() => panelState({ stats: stats({ level: "warn", ratio: 0.85, lastBackupAt: 1 }) }));
    expect($("bnQuota").classList.contains("show")).toBe(true);
    expect($("quotaTtl").textContent).toBe("Storage is filling up.");
    await mountPanel(() => panelState({ stats: stats({ level: "critical", ratio: 0.95, lastBackupAt: 1 }) }));
    expect($("quotaTtl").textContent).toBe("Storage is 95% full.");
  });

  it("should show the data-loss banner instead of the quota one, and enable restore", async () => {
    await mountPanel(() => panelState({ stats: { ...panelState().stats,
      health: { level: "critical", ratio: 0.99, lastBackupAt: 1 },
      eviction: { lost: true, was: 12, hasBackup: true } } }));
    expect($("bnLost").classList.contains("show")).toBe(true);
    expect($("bnQuota").classList.contains("show")).toBe(false);   // one alarm, not two
    expect($("restoreBtn").disabled).toBe(false);
  });

  it("should disable restore when there is no backup to restore", async () => {
    await mountPanel(() => panelState({ stats: { ...panelState().stats,
      eviction: { lost: true, was: 12, hasBackup: false } } }));
    expect($("restoreBtn").disabled).toBe(true);
  });

  it("should report quota, baselines and backup age in the stores view", async () => {
    await mountPanel(() => panelState());
    document.querySelector('[data-view="stores"]').click();
    await settle();
    const t = $("view-stores").textContent;
    expect(t).toContain("Baselines pinned");
    expect(t).toContain("10% of quota");
    expect(t).toContain("Last auto-backup");
  });

  it("should back up and restore from the stores view", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.includes("Back up now")));
    expect(calls.some((c) => c.type === "tt:makeBackup")).toBe(true);
    expect($("toastMsg").textContent).toContain("Backed up 4 endpoints");
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.trim().includes("Restore")));
    expect(calls.some((c) => c.type === "tt:restoreBackup")).toBe(true);
    expect($("toastMsg").textContent).toContain("Restored 4 endpoints");
  });

  it("should back up from the quota banner too", async () => {
    const calls = [];
    await mountPanel(() => panelState({ stats: { ...panelState().stats, health: { level: "warn", ratio: 0.85, lastBackupAt: 1 } } }), calls);
    await click($("quotaBackupBtn"));
    expect(calls.some((c) => c.type === "tt:makeBackup")).toBe(true);
  });

  it("should download a real restorable snapshot, not the panel view model", async () => {
    const calls = [];
    await mountPanel(() => panelState(), calls);
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.includes("Backup JSON")));
    expect(calls.some((c) => c.type === "tt:exportSnapshot")).toBe(true);
  });

  it("should surface a restore failure", async () => {
    await mount({ html: "sidepanel.html", module: MODULE, search: "?tabId=1",
      chrome: makeChrome({ tabs: [{ id: 1, url: "https://app.example.com/x" }], respond: (msg) => {
        if (msg.type === "tt:panelData") return panelState();
        if (msg.type === "tt:restoreBackup") return { error: "no backup available" };
        return { ok: true };
      } }) });
    document.querySelector('[data-view="stores"]').click();
    await settle();
    await click([...document.querySelectorAll("#view-stores button")].find((b) => b.textContent.trim().includes("Restore")));
    expect($("toastMsg").textContent).toContain("no backup available");
  });
});
