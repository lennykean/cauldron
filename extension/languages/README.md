# Python and Go language servers

The [editor](../../docs/how-it-works/workspace.md) uses a language server to find definitions, complete names, show references and hover information, rename symbols and report errors. Cauldron supplies a static Linux executable for each language. It runs in the container with the project's tools and packages, which can be a service such as `api`. VS Code talks to it over standard input and output.

The table lists the bundled versions and example response times from earlier runs.

| Language | Server | Packed | First answer | Later |
|---|---|---|---|---|
| Python | [ty](https://github.com/astral-sh/ty) 1.5.0, MIT | 15 MB | 2 to 3 s, with FastAPI | 10 to 40 ms |
| Go | [gopls](https://go.dev/gopls) 0.25.0, BSD | 11 MB | 8 s, with `net/http` | 30 ms |

Opening a language file loads its server on demand. To avoid builds during extension startup, [container-tools](../container-tools/ready/programs.ts) also supplies `gopls` and the Go debugger `dlv` (1.28.0, MIT, 6 MB packed) when preparing a Go environment for installed extensions. The [TypeScript server](../typescript) runs in a browser worker.

## Select a container for each file

[`src/place.ts`](src/place.ts) checks for a usable runtime in this order.

1. For Python, try the development container first if the project has a `.venv` there.
2. Check running services that mount the file, then services with a copy in their image.
3. Try the development container.

For example, `api/main.py` can resolve FastAPI even if only the `api` service has the package. [`src/server.ts`](src/server.ts) maps the editor path to `/app/main.py` in that service. Opening a definition in the package opens the service's file. The language status item next to `{}` can show `Python 3.13.18 in api`.

[Installed extensions](../../editor/README.md#desktop-extension-host) that register definitions, completions and hover support for a language take over from its built-in server. The language status item then reads **An installed extension answers**. A linter alone can coexist with the built-in server.

Each container and project root (identified by `pyproject.toml`, `requirements.txt`, `go.mod` or similar files) gets its own server. Earlier measurements recorded 0.4 to 1 GB of browser memory per server. It exits three minutes after its last tab closes and starts again on demand, including after a container restart.

## Python diagnostics

By default, ty reports syntax errors, undefined names and missing modules. If ty starts in the development container while a stopped service mounts the first file, the editor hides missing-module reports because the service may have the packages. A copy in the service image alone does not count. Files that share the container and project root reuse the server and its startup decision until the server restarts.

For each file, the editor also suppresses a missing import such as `shop` if `shop.py` or `shop` exists beside it.

Enable `cauldron.languages.checkTypes` for type checking. Partially typed projects can produce many more diagnostics with it enabled (150 in one Flask run).

## Add a language server

1. Add a static Linux arm64 executable in [`servers.ts`](servers.ts). If installed extensions would otherwise build it, add it to `LOOKED_FOR` in [`programs.ts`](../container-tools/ready/programs.ts) and retain the build information they use to check its version.
2. Define startup arguments, runtime detection and project root markers in [`src/languages.ts`](src/languages.ts).

[`manifest.ts`](manifest.ts) binds `F12` only for the listed languages in a focused, non-embedded editor without a definition provider. For Python and Go, [`src/extension.ts`](src/extension.ts) tries to start the server and find the definition. For languages in `WITHOUT`, such as C, Java and Rust, it offers to search for the selection or the word under the cursor.

## Language server limitations

- When the service image contains a copy of the source, the server sees older versions of closed files until the image is rebuilt.
- If a multi-stage build leaves only the compiled program in the image, the development container needs the Go toolchain to run the Go language server.
- Tests and their results do not show up next to the code.

Run the first test in `extension/` and the second after [editor setup](../../editor/README.md#build-and-run-the-editor).

```sh
npm run test:languages   # in extension/, without a browser
npm run test:languages   # in editor/, in Chromium with the real machine. First: npm run build:page
```
