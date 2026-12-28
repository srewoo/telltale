import { defineConfig } from "vitest/config";

const NODE_TESTS = ["test/unit/**/*.test.js", "test/integration/**/*.test.js"];
// Scripts that run inside a page and patch window/document.
const DOM_CAPTURE = ["test/integration/content.test.js", "test/integration/interceptor*.test.js"];

// Telltale test configuration.
// - Pure-logic libs + capture scripts are unit-tested.
// - db / tier2 / background are integration-tested with fake-indexeddb + a
//   chrome API mock.
// - UI controllers are tested in jsdom against the real HTML markup.
export default defineConfig({
  test: {
    globals: true,
    // Two projects, because jsdom start-up dominates run time and only the UI
    // controllers and page-side capture scripts need a DOM.
    projects: [
      { extends: true, test: { name: "node", environment: "node", include: NODE_TESTS, exclude: DOM_CAPTURE, setupFiles: ["test/helpers/setup.js"] } },
      { extends: true, test: { name: "dom", environment: "jsdom", include: ["test/ui/**/*.test.js", ...DOM_CAPTURE], setupFiles: ["test/helpers/setup.js"] } },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary", "html", "lcov"],
      reportsDirectory: "coverage",
      include: ["extension/src/**/*.js", "extension/ui/**/*.js"],
      // Templates are build INPUT, never loaded at runtime: the tests exercise the
      // generated files, and gen-interceptor.test.js proves the two agree.
      // Vendored code has its own upstream tests.
      exclude: ["extension/src/*.template.js", "extension/src/vendor/**"],
      // Just below what is achieved, so a regression fails CI.
      thresholds: {
        lines: 95,
        functions: 90,
        statements: 92,
        branches: 82,
      },
    },
  },
});
