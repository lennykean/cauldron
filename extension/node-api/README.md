# Node.js modules for VS Code extensions

Cauldron bundles a subset of Node.js modules with built-in VS Code extensions. For example, [js-debug](../js-debug) uses `child_process` to start the project's Node.js executable and `net` to reach its inspector. The [editor](../../docs/how-it-works/workspace.md) runs the debugger in the browser and sends these requests to the container.

The [host for installed extensions](../../docs/how-it-works/workspace.md#vs-code-extension-host) uses its own [Node.js runtime](../../node/README.md). The compatibility limits below apply to the built-in modules in this package.

Bundle the extension with `nodeApi()`. At startup, activate [container-tools](../container-tools) and wait for `tools.environment`. It resolves to `undefined` in a window without a container. [`from-desktop/src/extension.ts`](../from-desktop/src/extension.ts) sets the host before loading the desktop extension code.

```ts
// Build with Rolldown.
await rolldown({ input, external: ['vscode'], ...nodeApi() });

// In the extension entry point.
export async function activate() {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')?.activate();
  const environment = await tools?.environment;
  if (!tools || !environment) return undefined;
  setHost(containerHost(tools.connection, environment));
}
```

## Module bundling and container access

[`bundle.ts`](bundle.ts) maps Node.js modules to `src/modules` and global names such as `process`, `Buffer` and timers to `src/globals.ts`. [`Host`](src/host.ts) supplies files, processes and sockets. [`containerHost`](src/container-host.ts) reads files through the engine, so the image needs no file helper.

The bundle uses `readable-stream`, `buffer`, `events`, `path-browserify`, `util`, `string_decoder` and `@noble/hashes` from npm. The browser decompresses gzip and deflate.

## Node.js API compatibility

| Module | Behavior in a browser worker |
|---|---|
| `fs` | Callback and promise APIs use container files. Synchronous file access, `watch` and `watchFile` require `filesSync` for container files (see [sync-files](../sync-files)). Without it, synchronous calls see only files stored in memory by `remember(path, data)` or their own writes. |
| `child_process` | `spawn`, `exec` and `execFile` start container programs. The engine reports the process ID asynchronously, so `pid` is a substitute that `process.kill` accepts. `spawnSync` fails unless `answerSync` handles the request. `fork` needs a host implementation such as [node-worker](../node-worker). |
| `net` | `connect` reaches container ports, including loopback, and can resolve another container by name or Compose service. It cannot reach external hosts. Servers listen in the container on a Unix socket or on `127.0.0.1`. With `setOnListen`, as in js-debug, the callback handles path listeners and port listeners accept only in-page connections. |
| `http` | Uses `net` with the same destinations. The default `https` connection fails. |
| `worker_threads` | Scripts run on the calling thread and must be known at bundle time. |
| `inspector`, `tls`, `http2`, `dns` | Only the calls needed for js-debug startup are available. |

After [setup](../../docs/development/README.md), run `npm run test:node-api` in `extension/`. It compares the same programs using Node.js modules and the bundled implementations.
