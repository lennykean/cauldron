# Scry web proxy

Scry lets a program in a container ask the browser to download something for it. That's how `npm install` can work without [cauldron-bridge](../docs/installation/bridge.md), the program that opens direct connections from your computer. For SSH or an application that encrypts its own connection, use the bridge.

For example, Cauldron points npm at `http://scry/https/registry.npmjs.org/`. Scry reads that request, asks the browser to fetch the package details from `https://registry.npmjs.org/` and rewrites the download links so npm can fetch each package the same way.

Scry stays available when the bridge is connected. The browser extension can use it with Git, npm, pip, apt and apk. On a web page, the [site's cross-origin rules](#web-page-restrictions) determine which requests succeed. See [client settings](../docs/networking.md#https-client-configuration) for how Cauldron configures each tool.

## HTTP requests and response rewriting

The [gateway](../docs/networking.md#scry) passes each connection to [`Scry.handleConnection`](src/scry.ts) as a readable stream and a writable stream. It accepts two request forms.

- `http://scry/https/HOST/PATH`, and `http://scry/http/HOST/PATH`
- A plain `http://HOST/PATH` on port 80

A plain HTTP request stays HTTP. For proxy URLs, the path specifies the upstream protocol. Scry rewrites visible redirect locations, npm JSON and PyPI package lists. By default it buffers uploads up to 256 MiB and returns `413` above that limit. It passes package indexes larger than 64 MiB through without rewriting them.

| File | What it does |
|---|---|
| `src/scry.ts` | Connections and requests |
| `src/http.ts` | Reads and writes HTTP/1.1 |
| `src/address.ts` | Which addresses are refused |
| `src/rewrite.ts` | Forms of addresses, redirects and package lists |
| `src/tls.ts` | Recognizes a program that wants to encrypt itself, and which host it wants |
| `src/extension/service-worker.ts` | Makes the requests in an extension, and sees and changes what `fetch` hides |
| `src/extension/helper.ts`, `forward.ts` | Scry's way to that service worker |
| The rest of `src/extension/` | An extension that has nothing but Scry, for the tests |

### How the browser extension handles `fetch` limits

In an extension, the service worker makes the requests. It marks each one with `#scry-TOKEN` at the end of its address, a part that Chrome never sends. So rules of `declarativeNetRequest` and events of `webRequest` can belong to a single request. The extension needs the permissions `webRequest` and `declarativeNetRequestWithHostAccess`, and access to all sites.

| Limit of `fetch` | What Scry does in an extension |
|---|---|
| It cannot set `User-Agent`, `Cookie`, `Referer`, `Origin` and `Accept-Encoding`, and adds `Sec-Fetch-*` | A rule for this request sets and removes them. It goes away when the request ends |
| It hides `Set-Cookie` | Read from `webRequest`, and passed on to the program. Chrome does not store it |
| It hides everything about a redirect that it does not follow | Status and headers come from `webRequest` |
| It unpacks the body, so the length and `Content-Encoding` are wrong | A rule removes `Content-Encoding`, so the bytes stay as they came. Scry only unpacks package lists that it changes |
| A streamed upload needs HTTP/2 | Scry buffers the upload and answers `Expect: 100-continue` itself |

Chrome reports the extension's own requests through `webRequest` only when the request and the listener run in the same process. The engine's page uses shared memory and runs in another process.

Responses return to Scry over a `BroadcastChannel` with up to 4 MB in flight. If the program stops mid-download, Scry cancels the request.

Chrome can stop a service worker after 30 seconds of inactivity. During requests the extension sends a message every 20 seconds. If the worker stops, the next one can retry a pending `GET` or `HEAD`. Once a write has begun, the connection fails so the site cannot receive the same write twice.

### Web page restrictions

On a web page, the runtime uses `new Scry(null)` in the kernel worker. It can run in any page worker, subject to the browser's `fetch` restrictions.

- Sites must allow cross-origin reads. In the site tests, npm, PyPI and Go's module proxy allowed them. GitHub, Debian and Alpine refused. For a refusal the container gets `502` with `X-Scry-Error: site-refuses`, and an event names the site.
- The browser follows redirects itself, hides `Set-Cookie`, and unpacks answers.
- Only `Accept`, `Accept-Language`, `Authorization`, `Content-Type` and `Range` go along. Any other header would make the browser ask the site for permission first, and most sites do not answer that.

`node test/run-page.ts --real` shows which of the sites that tools need allow it.

## Request privacy and network restrictions

Scry makes requests for programs in containers. It keeps the browser's saved credentials out of those requests and restricts where the programs can connect.

1. **Browser credentials.** Every request uses `credentials: 'omit'` and `cache: 'no-store'`. The browser omits cookies, stored HTTP passwords and Windows logins.
2. **Logs.** Events contain the kind, host, port and reason. Scry leaves request contents out of logs.
3. Scry restricts private destinations. It refuses addresses such as `127.0.0.1`, `10.0.0.1`, `0x7f.1` and `[::1]` before connecting. For hostnames, `targetAddressSpace: 'public'` asks Chrome to refuse a private destination. The extension handles redirects manually. On a web page the browser follows them.
4. **Direct HTTPS.** Scry needs to read the request to pass it to the browser. If a program has already encrypted it, Scry reports the host in a failure event so Cauldron can suggest the bridge.

The Scry library accepts [address policy options](src/address.ts) such as `allowLocalHosts`. The [Cauldron runtime](../machine/src/platform-browser.ts) uses the defaults in the page and extension and exposes no Scry setting for private hosts. The [bridge option `--allow`](../docs/using/networking.md#reach-the-internet-or-a-private-address) leaves Scry's policy unchanged.

### Limits of browser address checks

- Chrome connects before it checks. A name that leads to a private address gets a TCP connection, and perhaps the first message of TLS. No HTTP is sent. The test sees this at a server that counts bytes.
- Proxies can prevent Chrome from identifying the destination address. Chrome then refuses the request.
- Chrome's list omits reserved ranges `224.0.0.0/4`, `198.18.0.0/15` and `240.0.0.0/4`. Scry refuses literal addresses in those ranges. A hostname resolving into one of them can pass the browser check.
- A redirect to a private name can reach the program in the extension. The extension cannot resolve the name itself, so Chrome checks it on the next request.

## Run the Scry tests

After [development setup](../docs/development/README.md), run these commands in `scry/`.

```sh
. ../tools/env.sh
npm install
npm run typecheck
npm run test:safety   # as an extension, with servers on this PC. Half a minute
npm run test:page     # the same without the extension
npm run test:tools    # git, npm, pip, apt and apk in containers. Needs Docker and the internet
```

The tests start Chrome for Testing with a temporary profile, and with limits for memory and time. For `test:safety` and `test:tools`, `npm run build` puts Scry into an extension of its own in `dist/extension`. `npm run test:engine` in [extension/](../extension) tests it in Cauldron's extension. The containers of `test:tools` have no network. [test/relay.ts](test/relay.ts) and [docker/mux.py](docker/mux.py) lead their connections to ports 80 and 443 to Scry.

## Request latency, throughput and memory use

| Between a program and a server on the same PC | M-series Mac, with a load of 280 | Windows, 16-core desktop PC |
|---|---|---|
| Time for a small request | 45 ms | 7.8 ms |
| Download of 16 MB | 59 MB/s | 38 MB/s |
| Upload of 8 MB | 9 MB/s | 42 MB/s |
| Memory of Chrome and the test | 429 MB | 596 MB |
