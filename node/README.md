# How installed VS Code extensions use Node.js APIs

A VS Code extension can read files and start programs in your container even when the image has no Node.js installation. The [extension host](../docs/how-it-works/workspace.md#vs-code-extension-host) runs the extension's JavaScript in a browser worker. This package implements the Node.js APIs it uses and passes file, process and network requests to the container.

A terminal command such as [`node sum.js`](../docs/how-it-works/programs.md) runs the Linux executable from your image. Changing the image can change that version of Node.js. The editor supplies the extension worker independently. Some built-in tools, such as [TypeScript](../extension/typescript/README.md), use [a smaller set of APIs](../extension/node-api/README.md).

See [Desktop extension host](../editor/README.md#desktop-extension-host) for installation and startup, [Linux system calls](#linux-system-calls) for file access and [compatibility limits](#nodejs-compatibility-limits) for unsupported APIs.

## Build and test

[`editor/scripts/build.mjs`](../editor/scripts/build.mjs) builds the runtime and VS Code's desktop extension host together. For a separate runtime build, follow [development setup](../docs/development/README.md) and start in `node/`. The checks in `core/` need the machine and CLI tools built. The [comparison runner](../core/test/node-worker/run.ts) compares output and exit codes with the Node.js executable in `node:24-alpine`. That tag can change independently of the worker's Node.js 24.24.0 sources.

The final command tests installed extensions in a built editor. Choose at least one extension from [`editor/tests/desktop.json`](../editor/tests/desktop.json). In the main checkout, save its archive as `.cache/compat/<id>.vsix` and unpack it into `.cache/compat/<id>/`. The [test store](../editor/tests/desktop.mjs) reads the files in `.cache/compat/<id>/extension/`, including `package.json`. Set `ONLY=ID,ID` to select specific IDs. The [test runner](../editor/tests/desktop.test.mjs) skips IDs without a cached archive.

```sh
npm ci && npm run build          # dist/node-24.js. Downloads Node's official source once, see source.sh
npm run typecheck && npm test
cd ../core && npm run node-worker  # Chrome checks against the image, simulated replies and network requests
npm run node-worker -- --own blocklist socketaddress  # selected upstream Node.js tests
cd ../editor && node --test tests/desktop.test.mjs  # unchanged extensions in the editor
```

Check the editor test output for a passing `<id> works without a change` case for each intended extension and a nonzero test count. A run with no matching archives can finish without exercising any extensions.

## Runtime implementation

Node.js normally uses C++ bindings to V8. Compiling that layer to WebAssembly would also require V8 or an implementation of its interface. Cauldron uses Chrome's JavaScript engine and implements the bindings that the Node.js library needs.

| Part | Implementation |
|---|---|
| Node.js library (`lib/`) | Node.js 24.24.0 with the changes in [`patches.ts`](patches.ts) |
| `internalBinding(...)` | TypeScript implementations in [`src/bindings`](src/bindings) |
| zlib, Brotli and HTTP parser | Node.js C sources compiled to WebAssembly by `native/build.sh` |
| TLS and certificates | OpenSSL from Node.js, compiled to WebAssembly by `native/openssl.sh` and connected to streams by `src/bindings/tls_wrap.ts` |
| `crypto` and WebCrypto | The same OpenSSL with `native/keys.c` and `native/crypto.c`. Common hashes in `src/digests.ts` avoid starting OpenSSL for those operations alone. |
| Event loop | `src/loop.ts` and `src/turns.ts` implement the phases of libuv |
| Constants, options and errors | `scripts/describe.cjs` runs in Node.js to generate `data/node-24.json` |
| Desktop extension host | [`host/build.ts`](host/build.ts) bundles VS Code's source with Cauldron's patches |

### Linux system calls

When an extension reads an environment file, the worker sends a request to `/opt/cauldron/libexec/calls`. This process holds the open files and child processes for the worker. It asks [Baba Yaga](../docs/how-it-works/kernel.md), Cauldron's Linux compatibility layer, to carry out the Linux call.

```mermaid
sequenceDiagram
    title Reading an open file from an installed extension
    participant N as Node.js worker
    participant R as Container tools
    participant C as calls process
    participant K as Baba Yaga
    N->>R: Read request via port
    R->>C: Write to stdin
    C->>K: Read file
    K-->>C: Return bytes
    C-->>R: Reply on stdout
    R-->>N: Copy to shared memory
```

The [container tools relay](../extension/container-tools/door/door.ts), called the door in the source, starts the `calls` process and copies bytes between message ports and standard streams. The extension worker cannot select a different program for this relay. [`calls.rs`](../cli/tools/programs/src/calls.rs) documents the message format. It also uses `epoll` to report connection and child process events.

For synchronous calls, the Node.js worker sleeps in `Atomics.wait` while a second worker, [`porter.ts`](src/porter.ts), copies the reply into shared memory. The page must be cross-origin isolated.

- For callback and promise versions of read operations such as `stat`, `open`, `read` and `readdir`, `performLater` in [`src/requests.ts`](src/requests.ts) can send multiple requests without blocking. `calls` executes them in order. A read cannot accidentally use a file descriptor reassigned by a later open, and consecutive directory listings need only one directory open at a time.
- [`src/door.ts`](src/door.ts) waits for outstanding replies before exceeding 128 requests, 512 KiB of requests or 4 MiB of expected replies. `UV_THREADPOOL_SIZE` does not change these limits.
- Writes wait for a reply. To reduce round trips, [extension extraction](../extension/extension-packs/README.md) groups whole files in batches of up to 1 MiB for `storeFiles` in `src/files.ts`. Larger files transfer separately.

### Child Node.js processes

Extensions often start a language server using `process.execPath`. The host sets that path to `/opt/cauldron/libexec/node`, so the child can use the same runtime even when the environment has an older version of Node.js or none at all.

```mermaid
sequenceDiagram
    title Starting a child with the extension host runtime
    participant P as Parent process
    participant C as libexec/node
    participant R as calls relay
    participant S as Starter worker
    P->>C: Run process.execPath
    C->>R: Connect via /tmp
    R->>S: Forward startup request
    Note over S: Start Node.js worker
    S-->>R: Connect worker ports
    R-->>C: Relay child requests
```

The child is a container process with its own arguments, environment, open files and signals. It makes Linux calls on behalf of its worker. The runtime passes the socket path to children in `CAULDRON_NODE` and hides it from `process.env`.

Each window keeps one `calls` process waiting on a socket in `/tmp`. It forwards the startup request through the container tools relay. [`src/starter.ts`](src/starter.ts) starts child workers independently because the parent worker may be blocked waiting for a child to exit. It requires a valid startup message before creating a worker. Workers start from `blob:` URLs and inherit the frame's rules.

### Contexts across `await`

Node.js uses V8 hooks to preserve `AsyncLocalStorage` across `await`. Browsers do not expose those hooks. [`src/awaits.ts`](src/awaits.ts) rewrites code around each `await` to retain the context while preserving stack trace locations. It processes Node's `lib/` at build time and application files as they load.

Parsing again took 0.1 to 0.25 seconds per megabyte in earlier measurements. To limit this cost, rewriting begins with the first file containing `AsyncLocalStorage` and continues for subsequent files. Earlier files lose the context at `await`. The same limitation applies to `eval`, `new Function`, `vm` contexts and the program bundled with the worker (`cauldronProgram`). A rewritten function's `toString` shows the changes.

### Worker threads

Each `worker_threads` thread has a browser worker running the same script and its own process in the container. `src/starter.ts` manages the threads so a caller can block immediately after starting one.

A browser worker receives ordinary messages only when its event loop runs. Node.js also supports `receiveMessageOnPort` after a thread wakes from `Atomics.wait`. [`src/office.ts`](src/office.ts) stores messages in shared memory for synchronous retrieval. Shared memory objects and compiled WebAssembly still travel through browser messages.

Earlier measurements put startup at about 0.4 seconds per thread and idle memory at about 75 MB. The following limits apply.

- File descriptors are local to each thread. `SHARE_ENV` gives each thread a copy of the environment.
- `postMessage` reports an error for `crypto` keys and `Blob` objects.
- The window's 32 process slots include the first Node.js process and the waiting relay. Worker threads and child Node.js processes share the remaining 30.
- `resourceLimits` has no effect.

### Node.js in windows without a container

The editor waits for an environment before activating installed extensions. The runtime itself can start without a container if it receives no `doors`. [`src/nowhere.ts`](src/nowhere.ts) answers basic startup calls such as reading the clock. Timers, messages, `crypto`, `zlib` and WebAssembly still work. File operations report `ENXIO: there is no container in this window` and spawning a process fails with `ENXIO`. Network access also fails. The test for `fetch` expects the name lookup error `getaddrinfo EAI_AGAIN example.com`.

### Validation of container responses

Another program in the container can replace `calls`. `isPossible` in `src/door.ts` checks each result against the request. An invalid result closes the connection and ends the worker. The [browser test](../core/test/node-worker/page.ts) includes fourteen simulated programs that return invalid or incomplete responses.

## TLS

For direct TLS connections, the extension worker uses the OpenSSL version bundled with Node.js 24.24.0. The relay carries the application's encrypted TLS traffic.

- OpenSSL requires the browser's `crypto.getRandomValues` for randomness.
- The runtime starts with the trusted certificates in Node's source. `NODE_EXTRA_CA_CERTS`, `--use-system-ca` and `--use-openssl-ca` can add certificates from the container. Whoever controls the container can supply an additional authority.
- The build compiles AES without lookup tables. The GHASH step of AES-GCM still uses a 16-entry table and may expose timing information. In earlier Chrome measurements with both ends of the connection in one thread, AES-128 reached 6 MB/s, AES-256 reached 5 MB/s and ChaCha20 reached 30 to 35 MB/s.
- Certificate verification respects `rejectUnauthorized: false` and `NODE_TLS_REJECT_UNAUTHORIZED=0` set by the program. The runtime ignores the latter setting when inherited from the container and reports it on standard error.

With `cauldron-bridge` off, [`src/detour.ts`](src/detour.ts) hands external HTTPS requests to [Scry](../docs/networking.md#scry). The browser makes the connection and checks the certificate.

- `getPeerCertificate()` returns an empty object, which also reaches a custom `checkServerIdentity`. A check requiring a specific certificate fails.
- `rejectUnauthorized: false` cannot override the browser's certificate checks.
- Client certificates, custom trust lists, certificate revocation lists, shared keys, WebSockets, HTTP/2 and non-HTTP protocols require the bridge for external access. The [runtime](#nodejs-compatibility-limits) does not support HTTP/2 even with the bridge.
- An unreachable site produces an HTTP 502 response with `X-Scry-Error`.

[`tests/tls.cjs`](tests/tls.cjs) compares results with Node.js for certificate name mismatches, expiration, unknown issuers and other cases.

## Keys, signatures and ciphers

[`tests/crypto.cjs`](tests/crypto.cjs), [`tests/crypto-ciphers.cjs`](tests/crypto-ciphers.cjs) and [`tests/webcrypto.cjs`](tests/webcrypto.cjs) compare the worker with the Node.js version in `node:24-alpine`, including error messages for incorrect keys, changed tags and invalid signatures.

- The runtime implements Node.js algorithms and errors independently of the browser's `crypto.subtle`.
- Operations run immediately in the extension worker, even with a callback or promise. Earlier measurements recorded about 0.4 seconds of blocked worker time for a 2048-bit RSA key, about 12 MB/s for AES and 60 MB/s for ChaCha20.
- The runtime cannot reserve memory that the system will never write to disk, so `secureHeapUsed` reports zero.

## Extension isolation

An extension can change everything inside its worker, including this package’s JavaScript. Outside the worker, the editor limits requests through the sandboxed frame, the rules in `editor/overlay/src/vs/code/browser/installedExtensions` and the [relay to the container](#linux-system-calls). The process that handles requests (`calls`) runs with the permissions of that container.

## Node.js compatibility limits

- `crypto` lacks Argon2, KMAC and other `Mac` implementations, cSHAKE, TurboSHAKE, KangarooTwelve, ML-KEM, ML-DSA, SLH-DSA, SPKAC, key loading from PKCS#12 files or OpenSSL stores, and RSA keys with more than two primes.
- HTTP/2, SQLite, UDP, Zstandard, native add-ons and the Node.js inspector are unsupported in this runtime. The [JavaScript debugger](../extension/js-debug/README.md) uses the inspector in the image's Node.js executable.
- `enableTrace` on a TLS connection produces no output. Servers cannot accept ticket keys through a callback.
- `vm` contexts share built-in objects such as `Array`. Even strict code can assign to an undeclared name.
- Unhandled promise rejections are reported one event loop turn later. `util.inspect` and `console.log` display nearly all promises as `<pending>`, including resolved promises.
- A remote disconnect can produce `write ECONNRESET` where Node.js reports `read ECONNRESET`. The cause is unknown.
- Opening a named pipe for reading blocks `calls` until a writer opens the other end. With a promise, JavaScript continues until its next container operation. Even `process.exit` cannot end the container process during the wait.
- A child Node.js process beyond the [30 shared slots](#worker-threads) exits immediately with `EAGAIN`.

## Licences

Node and the projects in it are under the licences in Node's `LICENSE`. The build puts it next to the script, as `node-24.LICENSE.txt`.
