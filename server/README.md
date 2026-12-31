# Local Cauldron server

The local server serves the Cauldron editor from your computer. It gives a full local build three features a static site can't supply on its own. It can fetch images and Git repositories for the editor, give each web app its own [Preview address](../preview/README.md) and start [cauldron-bridge](../bridge/README.md) for connections outside Cauldron.

The [engine and containers](../docs/how-it-works/engine.md) still run inside the browser. In the [Gitea example](../docs/using/compose.md#run-gitea-with-postgresql), the server can fetch the repository and images, but Gitea connects to PostgreSQL entirely inside Cauldron.

## Start the local server

To open the editor from [your local build](../docs/development/README.md), start the server from the repository root with Node.js 25 or later. The server needs no additional packages.

By default, the server reads files from `editor/dist/web`. You can specify a different folder and port at startup.

```sh
node server/serve.ts            # serves editor/dist/web
node server/serve.ts some/folder --port 8000
```

Open the printed address, normally <http://cauldron.localhost:2739/>. Use `--help` to list the options. Keep the same address, port and browser profile to return to your [saved files](../docs/how-it-works/files.md). The browser extension has its own engine and storage.

The editor in a [static Pages archive](../tools/pages/README.md#static-host-limits) skips the registry and Git proxies, per-port preview addresses and automatic bridge discovery. Serving the archive with this program leaves the server's proxy routes active. The server can still start its own bridge.

For public hosting, serve the static files only. **Keep the local server private.** A remote user with access to its registry proxy could direct requests from this computer to public HTTPS addresses and read the responses.

## Page hosting and browser storage

The editor, embedded extension views and the apps you preview need separate access to browser storage. [`serve.ts`](serve.ts) gives them different hostnames. The address you use also determines which installation’s saved data you see.

| Host | Response |
| --- | --- |
| `cauldron.localhost` | The editor and its services. Visits to `localhost`, `127.0.0.1` or `[::1]` redirect here so the browser uses the same storage origin. |
| `webview-1ab2.cauldron.localhost` and similar names | Only editor files for webviews, isolated from the workbench. |
| `8080.cauldron.localhost` and other port names | A page and service worker for [browser previews of published ports](../preview/README.md). The worker routes app requests to the container. |

For shared memory, the server sets `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: credentialless` on page files. Workers need the second header too. `Permissions-Policy: focus-without-user-activation=(self)` prevents previews from taking keyboard focus without user action.

[files.ts](files.ts) compresses text and Wasm with zstd, Brotli or gzip. The browser caches hashed files under `assets/` for a year and revalidates other files on each request.

- If cached files fail to load, the page can request `/fresh-files` and reload. The empty response carries `Clear-Site-Data: "cache"`, which preserves saved data.
- Only the page at `cauldron.localhost` can request `/room-on-disk`. Chrome can evict site data under disk pressure. [free-space.ts](free-space.ts) estimates the threshold as 2 GB or 10% of the disk, whichever is smaller. A reply such as `{"lessThan": 3000000000, "deletesBelow": 2000000000}` reports a range in bytes. `lessThan` is null when ample space remains.

## Image registry proxy

A web page cannot read responses directly from registries such as Docker Hub. The engine asks [registry.ts](registry.ts) for a manifest using a path on its own origin.

```
/registry/registry-1.docker.io/v2/library/alpine/manifests/latest
```

- For a public image the server obtains a token. When a login is required, it relays the `401` challenge with a local token URL so the page can sign in. It follows redirects to storage services without forwarding the login.
- The server caches public layers and manifests by digest in `.cache/registry`. The default limit for cached layers is 40 GiB. `--cache FOLDER` changes the directory. The cache recognizes anonymous tokens it issued and excludes data that requires a login. A hit avoids another Docker Hub pull.
- The server rechecks tags on demand after one minute. The `x-cauldron-cache` header distinguishes `kept` (cache hit), `current` (validated with the registry), `old` (registry unreachable, rate limited or unavailable) and `new` (downloaded).
- A broken layer download resumes where it stopped. The server checks the digest before releasing the last piece.
- `/registry/docker.io/v1/search?q=redis&n=25` searches Docker Hub at `index.docker.io`. Only the term and result count go along.

For `docker push`, the server streams uploads directly to the registry or a destination the registry supplies. The page receives an opaque path, `/registry/HOST/upload/ID`, for that destination. The login only goes to the registry itself. For a layer, `HEAD` checks the destination repository even if the layer exists in the cache.

The mirror from `tools/env.sh` applies to Docker Hub pulls. `--mirror NAME=URL` sets another one. Uploads bypass mirrors and the download cache.

## Git HTTPS proxy

When Cauldron uses a [Git login](../docs/logins.md#credential-use-by-type), the page uses [git.ts](git.ts) to reach Git servers that restrict browser requests. A clone starts with a request for the repository's references.

```
/git/github.com/acme/shop.git/info/refs?service=git-upload-pack
```

The proxy accepts only the three request types of Git's smart HTTP protocol and their response types. It returns errors as short plain text and streams pushes as they arrive. The server sends credentials only to the named Git server. For a redirect it returns `x-cauldron-moved` with the new repository address. It does not log requests. Connections use HTTPS. Tests can override destinations with `gitServers` and `registries`.

## cauldron-bridge connection

The command-line server normally starts [cauldron-bridge](../bridge/README.md) if the binary exists. `tools/build.sh` builds it, or use `node bridge/build.mjs native`. With `--no-bridge` or a missing binary, the full build still has Preview and the Git and registry proxies. The bridge switch in Cauldron disconnects the engine without a server restart.

- `GET /bridge` returns `204` when the server provides a bridge and `404` otherwise. Cauldron's bridge client then opens a WebSocket at `/bridge`. [bridge.ts](bridge.ts) forwards that connection and supplies the token on the server side.
- The upgrade requires the page's `Host` and `Origin`. Other websites, previews and webviews receive `403`. Local programs can supply their own headers, so these checks apply to browser pages.
- The bridge ends with the server, including after a server crash. If only the bridge exits, the next connection starts it again. Cauldron retries automatically.
- Containers cannot reach private addresses or the computer itself by default. `--allow 10.0.0.0/8` permits a private network and `--allow 127.0.0.1` permits loopback destinations. These options apply to all containers using this bridge and to the proxies. The server's own port stays closed to containers.

## Server access rules

- The server listens on `127.0.0.1` and, when available, `::1`. It checks the hostname so a domain pointed at loopback cannot use the server.
- `npm run dev -- --docker` puts the development proxy address after the `#` in the editor URL. The page verifies the address at `/development-proxy` and ignores addresses the server does not recognize.
- Browser access to `/registry/` and `/git/` is limited to the local page and additional origins named by `--origin`. The proxies accept only registry operations (manifests, blobs, tags, referrers, search, tokens and uploads) and Git protocol requests. Registry responses cannot run as pages of the server.
- Private destinations require an explicit option such as `--allow 192.168.1.0/24` for a local registry or Git server. Addresses are checked after name resolution, before connecting and after redirects.

## Tests

In `server/`, install the test dependencies and run the suite.

```sh
npm ci
npm test
```

[test/bridge.test.ts](test/bridge.test.ts) uses the real cauldron-bridge. Without it, these tests are skipped and say how to build it.
