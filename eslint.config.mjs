import js from "@eslint/js";
import globals from "globals";

export default [
  // Generated and vendored files are checked through their sources.
  { ignores: ["dist/", "coverage/", "node_modules/", "prototype.html", "extension/src/interceptor.js",
    "extension/src/content.js", "extension/src/vendor/", "extension/src/*.template.js"] },
  js.configs.recommended,
  {
    languageOptions: { ecmaVersion: 2024, sourceType: "module" },
    rules: {
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-var": "error",
      "prefer-const": ["error", { destructuring: "all" }],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-eval": "error",
      "no-implied-eval": "error",
      "max-lines": ["error", { max: 300, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: true, skipComments: true }],
    },
  },
  { files: ["extension/**/*.js"], languageOptions: { globals: { ...globals.browser, ...globals.webextensions } } },
  { files: ["scripts/**", "test/**", "*.mjs"],
    languageOptions: { globals: { ...globals.node, ...globals.browser, ...globals.vitest } },
    rules: { "max-lines": "off", "max-lines-per-function": "off" } },
];
