# Telltale

A browser extension that learns what your API normally returns from the traffic a site already makes, and tells you when a response drifts from it. No spec, no backend, no account. Everything stays in your browser.

## What it catches

| Finding | Severity |
|---|---|
| A dependable field disappeared, or changed type | High |
| An endpoint stopped returning JSON (often a login page) | High |
| Error rate jumped above normal | High |
| First `null` on a field that was never null; field missing from some list items | Medium |
| Response time 3x slower than usual | Medium |
| `Deprecation` / `Sunset` header announced; API version header changed | Medium |
| New field, new enum value, number far outside its usual size | Low |

It understands REST, GraphQL (per operation), WebSocket frames (per message type; text, MessagePack and protobuf) and gRPC-web.

You can also pin an approved baseline, compare traffic with an OpenAPI 3.x or Swagger 2.0 file (JSON or YAML), diff two environments, and export TypeScript, Zod, JSON Schema or OpenAPI.

## Install from source

Requires Node 22.12 or newer (`nvm use`).

```sh
npm ci
npm run build
```

Then load an unpacked build in the browser:

| Folder | For |
|---|---|
| `dist/extension` | Chrome, Edge, Brave and other Chromium browsers, version 114+ |
| `dist/extension-deep` | The same, plus Deep Capture through Chrome's debugger |
| `dist/extension-firefox` | Firefox 140+ (experimental, no Deep Capture) |

Open a site, click the Telltale icon, turn capture on, and reload the tab.

## What each build can see

| Traffic | Standard | Deep |
|---|---|---|
| `fetch` and XHR, including `Request` bodies and cross-origin APIs | Yes | Yes |
| Same-origin iframes | Yes | Yes |
| WebSocket frames, text and recognised binary encodings | Yes | Yes |
| Web workers, streaming, opaque responses | Counted as not captured | Yes |
| Server-sent events, requests made by service workers | No | Yes |

## Privacy

Site access is requested one origin at a time, when you turn capture on. The default mode stores field names, types and orders of magnitude, never values. To notice new enum values it keeps a salted fingerprint of short code-like strings; you can turn that off in Options. Details are in [the privacy policy](extension/ui/privacy.html).

## Development

```sh
npm test             # everything
npm run test:unit    # logic and worker, a few seconds
npm run test:ui      # DOM tests
npm run e2e          # loads the built extension in a real Chromium
npm run verify       # what CI runs
npm run gen          # after editing a *.template.js or a lib they inline
```

| Path | Role |
|---|---|
| `extension/src/*.template.js` | Page-side scripts. `interceptor.js` and `content.js` are generated from them |
| `extension/src/lib` | Pure logic: shapes, inference, drift, spec, export |
| `extension/src/worker` | Service worker: message router, pipeline, storage |
| `extension/ui` | Popup, side panel, options |

## Contact

srewoo@gmail.com

## License

[MIT](LICENSE)
