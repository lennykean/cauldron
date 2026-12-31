# Synchronous file access for Node.js workers

When the [TypeScript server](../typescript) looks up an import, it needs to know immediately whether a file exists. The [editor](../../docs/how-it-works/workspace.md) can only reach the container through asynchronous messages. This package lets the TypeScript worker wait for a reply while the editor stays responsive.

For example, these calls look up a dependency and read a package manifest from the active container. The caller runs in a worker. A separate worker handles the messages to the engine.

```ts
// In the extension host, or in another worker:
const files = new SyncFiles(seat);
files.find('/app/node_modules/react'); // { path: '/app/node_modules/.pnpm/…/react', entry: { type: 'directory', … } }
files.read('/app/package.json'); // Uint8Array
```

[`service.ts`](src/service.ts) reads one container's files in a [worker](src/worker.ts) with its own engine port. Each caller creates [`SyncFiles`](src/sync-files.ts) with its own `Seat`, sends a request and waits with `Atomics.wait` for a reply in shared memory. This requires a worker on a cross-origin isolated page. The page's main thread cannot block this way.

The service and callers cache directory entries, so finding a missing package often needs no message. They read file contents afresh. `find` follows symbolic links and returns the resolved path, like `fs.realpathSync`.

The engine checks for changes at 150 ms intervals and reports affected directories through [`files/changes`](../../docs/docker-api.md#files). The service increments a counter in shared memory. Callers check it before using cached entries and see their own writes immediately.

[`pack.ts`](pack.ts) combines files shipped with the page into a single archive. [`packs.ts`](src/packs.ts) makes them visible alongside container files, including the editor's copy of TypeScript.

After [setup](../../docs/development/README.md), run the comparison in `extension/`.

```sh
npm run test:sync-files   # compares with Node's own functions
```
