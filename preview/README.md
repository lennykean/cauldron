# Browser previews of published ports

With a full build on the [local page server](../server/README.md), Preview can display a container's web app even when the bridge is off or the published port is busy on the computer. Chrome gives each app port its own origin. A service worker on that origin sends requests to the container inside the browser.

For example, `docker run -p 8080:80 nginx` makes nginx available at this address with the server's default settings.

```
http://8080.cauldron.localhost:2739/
```

Nginx receives a request for `localhost:8080` on its port `80`. Preview translates addresses in the reply. In the Chrome extension or on a static site, [Preview uses the bridge](../docs/how-it-works/network.md#preview) and connects to `localhost:8080` on the computer. The service worker described here belongs to the full local build.

## Request routing to containers

On the first visit, the page server supplies a page that installs the [service worker](src/worker.ts). The worker uses a [hidden frame](src/frame.ts) on the same origin to establish a direct channel to the runtime. The frame lives inside the Cauldron page and passes the channel on once.

```mermaid
---
title: How Preview loads the nginx page
---
sequenceDiagram
    participant Page as App page
    participant SW as Service worker
    participant Runtime as Runtime
    participant Web as nginx
    Page->>SW: Request the preview URL
    Note over SW,Runtime: Hidden frame passes a MessagePort
    SW->>Runtime: Forward request
    Runtime->>Web: Connect to port 80
    Web-->>Runtime: HTTP response
    Runtime-->>SW: Translate the response
    SW-->>Page: Return the page
```

- **Origins** separate apps on different ports from each other and from the engine. Each port has its own `localStorage`. As on `localhost`, ports [share cookies](../machine/src/cookies.ts). The runtime enforces [access between projects](../docs/networking.md#cross-project-preview-access). See [test/projects.test.ts](test/projects.test.ts).
- **HTTP** goes through [previews.ts](../machine/src/previews.ts). Its HTTP client uses [Gossamer](../docs/how-it-works/network.md#gossamer) connections and applies [CORS](../machine/src/cors.ts) and `SameSite` cookie rules between ports.
- **WebSockets** bypass service workers, so [page.ts](src/page.ts) replaces `WebSocket` before the app's own scripts run. The app page holds a Web Lock for each connection. The hidden frame watches for the browser to release that lock when the page closes or crashes. A `MessagePort` alone cannot signal that loss.

A separate preview tab also works while Cauldron is open in the same browser. If Cauldron closes, the tab reports the interruption and reconnects when Cauldron returns.

## Register ports in the host page

```ts
const host = new PreviewHost({ connect: (channel, place) => cauldron.servePreview(channel, place) });
```

Call [`host.open(port)`](host.ts) for each published TCP port. It creates the hidden frame. Leave the frame in place when the port closes so the app can restart. For automatic forwards at `32768` and above, the [editor](../editor/web/engine.ts) creates frames on demand.

## Embed an app preview

```ts
const view = new PreviewView(iframe, { home: 'http://cauldron.localhost:2739', onChange: ({ address, title }) => … });
view.open('http://localhost:8080/login');
view.go('back');
```

- `home` is the origin of Cauldron's page, also if the view is in another frame.
- `onChange` says where the app is, with the address as the app knows it. Pictures and other files that are not pages say nothing.
- `open` takes precedence over pending loads. If the service worker's installation page reloads while a new address is pending, [the view](view.ts) requests that address again and ignores older loads.
- `view.url(address)` is the address for a tab of its own.
- **All pages between the tab and the preview have to be at `cauldron.localhost` or a name under it.** Browsers keep the storage of frames apart by the site at the top, and a frame of another site never finds the service worker. A sandboxed frame in between needs `allow-same-origin` for the same reason.
- A Content Security Policy around the view needs `frame-src http://*.cauldron.localhost:2739`.

## Serve preview files

[`previewFile`](files.ts) supplies the responses for `PORT.cauldron.localhost`. Both [the local server](../server/serve.ts) and the development server in `desktop/` use it.

## Localhost compatibility and limitations

- Previews also show apps that only listen on `127.0.0.1` in their container. With Docker, these are a common mistake that is hard to find.
- Refusals because of CORS are in the console of the page, in Chrome's words, but not in the list of requests in its developer tools.
- `HttpOnly` cookies are only kept in memory. They are gone when Cauldron's page is closed.
- An app cannot have a service worker of its own.
- `WebSocket` does not work in the workers of an app.
- There is no login window for HTTP Basic, and answers are never kept in the browser's cache.
- An app that only speaks HTTPS does not work, and gets a page that says so.
- In a view, frames of other websites only show if these allow it with `Cross-Origin-Embedder-Policy`. In a tab of its own they work.

To open the app directly, [connect the bridge](../docs/installation/bridge.md) and use its active `localhost` port. That route bypasses the Preview service worker. The app must accept connections on the container's network address for a published port to work this way.

## Tests

After [development setup](../docs/development/README.md), run these commands in `preview/`.

```sh
npm ci
npm test
```

The tests run a small app and a Vite project in Chrome, using the runtime's preview code with stand-ins for the containers. [The editor integration test](../editor/tests/machine.test.mjs) uses the real runtime.

Use the Chrome build from `tools/chrome.ts`. In tests with Chromium 149 under Playwright, a service worker registered by a frame never started.
