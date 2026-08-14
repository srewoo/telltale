import { defineConfig } from "vitest/config";

// Telltale test configuration.
// - Pure-logic libs + capture scripts are unit-tested.
// - db / tier2 / background are integration-tested with fake-indexeddb + a
//   chrome API mock.
// - UI controllers are tested in jsdom against the real HTML markup.
export default defineConfig({
  test: {
    // Default to jsdom so UI + capture-script (window/DOM) tests work; pure-logic
    // tests don't care. Individual files may override via a docblock.
    environment: "jsdom",
    globals: true,
    include: ["test/**/*.test.js"],
    setupFiles: ["test/helpers/setup.js"],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html", "lcov"],
      reportsDirectory: "coverage",
      include: ["extension/src/**/*.js", "extension/ui/*.js"],
      // interceptor.template.js is build INPUT, never loaded at runtime — its
      // generated twin (interceptor.js) is what the tests exercise, and
      // gen-interceptor.test.js proves the two agree. Counting both would
      // double-count the same logic and report the source as dead.
      exclude: ["extension/src/interceptor.template.js"],
      // Gate aligned with the repo engineering standard. Achieved ~96% lines /
      // 87% functions; branches sit ~77% because the remaining branches are
      // fail-open `catch` paths and the XHR load path that need a live network
      // to exercise. Gates set just below achieved so regressions fail CI.
      thresholds: {
        lines: 92,
        functions: 85,
        statements: 92,
        branches: 75,
      },
    },
  },
});
