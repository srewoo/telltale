import { describe, it, expect } from "vitest";
import { trackLatency, trackErrorRate, trackHeaders, contentTypeEvent, latencyOf } from "../../extension/src/lib/health.js";

const run = (n, f) => Array.from({ length: n }, f).filter(Boolean).flat();

describe("latency", () => {
  it("should report a sustained slowdown, not one slow response", () => {
    const rec = {};
    expect(run(40, () => trackLatency(rec, 100))).toEqual([]);
    expect(trackLatency(rec, 5000)).toBeNull();
    const events = run(9, () => trackLatency(rec, 900));
    expect(events.at(-1)).toMatchObject({ type: "latency_spike", before: "100 ms" });
  });
  it("should ignore small absolute changes and missing timings", () => {
    const rec = {};
    run(40, () => trackLatency(rec, 10));
    expect(run(10, () => trackLatency(rec, 90))).toEqual([]);
    expect(trackLatency(rec, undefined)).toBeNull();
  });
  it("should keep a bounded history and summarise it", () => {
    const rec = {};
    run(500, () => trackLatency(rec, 50));
    expect(rec.perf.history.length + rec.perf.recent.length).toBeLessThanOrEqual(70);
    expect(latencyOf(rec)).toBe(50);
    expect(latencyOf({})).toBeNull();
  });
});

describe("error rate", () => {
  it("should report a healthy endpoint starting to fail", () => {
    const meta = {};
    expect(run(30, () => trackErrorRate(meta, 200))).toEqual([]);
    const events = run(8, () => trackErrorRate(meta, 503));
    expect(events[0]).toMatchObject({ type: "error_rate", severity: "high" });
  });
  it("should not count client errors, or alert on an endpoint that always fails", () => {
    const meta = {};
    run(30, () => trackErrorRate(meta, 200));
    expect(run(20, () => trackErrorRate(meta, 404))).toEqual([]);
    const flaky = { window: [], past: { n: 100, failed: 40 } };
    expect(run(20, () => trackErrorRate(flaky, 500))).toEqual([]);
  });
});

describe("headers", () => {
  it("should report a deprecation once", () => {
    const rec = {};
    trackHeaders(rec, { "content-type": "application/json" });
    expect(trackHeaders(rec, { deprecation: "true" })).toMatchObject([{ type: "deprecated", path: "$headers.deprecation" }]);
    expect(trackHeaders(rec, { deprecation: "true" })).toEqual([]);
  });
  it("should report a version change and a vanished version header", () => {
    const rec = {};
    run(12, () => trackHeaders(rec, { "api-version": "1" }));
    expect(trackHeaders(rec, { "api-version": "2" })).toMatchObject([{ type: "header_changed", before: "1", after: "2" }]);
    expect(trackHeaders(rec, {})).toMatchObject([{ after: "(absent)" }]);
    expect(trackHeaders(rec, null)).toEqual([]);
  });
  it("should report a JSON endpoint answering with a page", () => {
    const rec = { schema: { observations: 9 } };
    const html = { nonJson: true, status: 200, contentType: "text/html; charset=utf-8" };
    expect(contentTypeEvent(rec, html)).toMatchObject({ type: "content_type_changed", severity: "high", after: "text/html" });
    expect(contentTypeEvent(rec, { ...html, status: 502 })).toBeNull();
    expect(contentTypeEvent(rec, { nonJson: true, status: 204, contentType: "" })).toBeNull();
    expect(contentTypeEvent(null, html)).toBeNull();
  });
});
