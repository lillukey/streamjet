# StreamJet

StreamJet is a browser-style web client for loading websites through Scramjet and a Wisp WebSocket transport. This repository contains the static frontend; Wisp relay services are configured separately and are not hosted by this repository.

## Features

- **Browser interface:** address/search navigation, tabs, a local new-tab page, and fullscreen layout.
- **Wisp connection settings:** built-in Anura, Render Wisp, and Cloudflare Wisp endpoints, plus support for custom Wisp URLs.
- **Transport recovery:** server health checks, primary/fallback routing, remembered per-host route choices, request retries, and Wisp session rotation.
- **Request handling:** a service worker coordinates Scramjet navigation and applies built-in and remotely refreshed ad-block domain rules.
- **Browser-local preferences:** connection choices, custom servers, and search preferences are saved in the browser.

## How it works

The site is served as static files. Scramjet handles proxied page loading, while the selected Wisp endpoint provides the WebSocket transport. The service worker supports navigation, retry handling, and ad-block list caching. The Wisp endpoints themselves are independent services; availability and performance depend on the selected endpoint.

Third-party Scramjet and transport libraries are loaded from jsDelivr. Their versions and endpoint configuration are defined in `index.html` and `script.js`.

## Run locally

Serve the repository root from `localhost` or an HTTPS origin. For example:

```sh
python -m http.server 8080
```

Then open `http://localhost:8080/`. Opening the page directly with `file://` is not supported because StreamJet uses a service worker.

## Tests

The regression suite uses Node.js:

```sh
node --test tests/srcset-rewriter.test.cjs tests/wisp-session-manager.test.cjs tests/retry-policy.test.cjs
```

The CI workflow also runs JavaScript syntax checks with `node --check` on the application and test scripts.

## Deployment

Pushing to `main` triggers the GitHub Actions Pages workflow. It publishes the repository root as a static GitHub Pages site; no build step is required.
