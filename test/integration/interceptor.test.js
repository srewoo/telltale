import { describe, it, expect, beforeEach, vi } from "vitest";

const MARK = "__telltale_obs__";
const MODULE = "../../extension/src/interceptor.js";

// A minimal fetch Response stub that supports clone().text() + headers.get().
function fakeResponse(body, { contentType = "application/json", status = 200, url = "https://app.example.com/api" } = {}) {
  return {
    url, status,
    clone: () => ({
      headers: { get: () => contentType },
      text: () => Promise.resolve(body),
    }),
  };
}

function captureObs() {
  return new Promise((resolve) => {
    const onMsg = (e) => {
      if (e.data && e.data[MARK] === true) {
        window.removeEventListener("message", onMsg);
        resolve(e.data.obs);
      }
    };
    window.addEventListener("message", onMsg);
  });
}

async function loadInterceptor(fetchImpl) {
  delete window.__telltaleInstalled;
  window.fetch = fetchImpl;
  vi.resetModules();
  await import(MODULE);
  // hand the interceptor a nonce (source must be the window itself)
  window.dispatchEvent(new MessageEvent("message", { data: { __telltale_init: true, nonce: "nonce-1" }, source: window }));
  await new Promise((r) => setTimeout(r, 0));
}

describe("Tier-1 fetch interceptor", () => {
  it("should capture a JSON response shape without consuming the stream", async () => {
    const origFetch = vi.fn(() => Promise.resolve(fakeResponse(JSON.stringify({ id: 1, name: "x" }))));
    await loadInterceptor(origFetch);

    const obsP = captureObs();
    await window.fetch("https://app.example.com/api");
    const obs = await obsP;

    expect(origFetch).toHaveBeenCalled();         // original fetch still invoked
    expect(obs.method).toBe("GET");
    expect(obs.status).toBe(200);
    expect(obs.shape.children.id.type).toBe("number");
    expect(obs.shape.children.name.type).toBe("string");
  });

  it("should mark non-JSON responses as metadata-only", async () => {
    await loadInterceptor(() => Promise.resolve(fakeResponse("<html>", { contentType: "text/html" })));
    const obsP = captureObs();
    await window.fetch("https://app.example.com/page");
    const obs = await obsP;
    expect(obs.nonJson).toBe(true);
    expect(obs.shape).toBeUndefined();
  });

  it("should capture GraphQL operation info from the request body", async () => {
    await loadInterceptor(() => Promise.resolve(fakeResponse(JSON.stringify({ data: {} }))));
    const obsP = captureObs();
    await window.fetch("https://app.example.com/graphql", { method: "POST", body: JSON.stringify({ query: "query Q { x }" }) });
    const obs = await obsP;
    expect(obs.method).toBe("POST");
    expect(obs.gql).toMatchObject({ name: "Q", kind: "query" });
  });

  it("should be fail-open: a throwing clone() never breaks the caller", async () => {
    const res = { url: "u", status: 200, clone: () => { throw new Error("boom"); } };
    const origFetch = vi.fn(() => Promise.resolve(res));
    await loadInterceptor(origFetch);
    // The caller still receives the original response, no throw.
    await expect(window.fetch("https://app.example.com/api")).resolves.toBe(res);
  });

  it("should mark opaque (no-cors) responses as uncaptured (F1)", async () => {
    const opaque = { type: "opaque", status: 0, url: "https://cdn.other.com/x", clone: () => { throw new Error("opaque"); } };
    await loadInterceptor(() => Promise.resolve(opaque));
    const obsP = captureObs();
    await window.fetch("https://cdn.other.com/x", { mode: "no-cors" });
    const obs = await obsP;
    expect(obs.uncaptured).toBe("opaque");
    expect(obs.shape).toBeUndefined();
  });

  it("should flag a parse error for malformed JSON bodies", async () => {
    await loadInterceptor(() => Promise.resolve(fakeResponse("{bad json")));
    const obsP = captureObs();
    await window.fetch("https://app.example.com/api");
    const obs = await obsP;
    expect(obs.parseError).toBe(true);
  });
});
