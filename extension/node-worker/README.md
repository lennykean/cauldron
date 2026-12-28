# Node.js programs in browser workers

The built-in [TypeScript extension](../typescript) calls `child_process.fork` to start its language server. This package runs `tsserver.js` in a browser worker and passes it the active container's files. Completions can resolve project packages even when the image has no `node` binary.

[Installed VS Code extensions](../../docs/how-it-works/workspace.md#vs-code-extension-host) use a [separate Node.js runtime](../../node/README.md). A [terminal command](../../docs/how-it-works/programs.md) such as `node sum.js` runs the image's executable.

```ts
setHost({ ...containerHost(connection, environment), filesSync, fork: (script, args, options) => forkInWorker({ worker, home, user, seat }, script, args, options) });
// From now on, code for Node can do this:
const child = fork('/workspaces/shop/node_modules/typescript/lib/tsserver.js', ['--useNodeIpc']);
```

[`fork.ts`](src/fork.ts) starts the worker and carries messages, input and output. Inside it, [`worker.ts`](src/worker.ts) sets up `process`, `console`, other Node.js globals and uncaught error handling. [`loader.ts`](src/loader.ts) implements CommonJS `require` and resolves `node_modules`, `exports` and `imports`.

The worker loads modules from [node-api](../node-api) and reads files through [sync-files](../sync-files). A project can supply the code it loads, so the worker receives a file channel for one container and no direct connection to the engine.

## Worker lifecycle and Node.js limitations

- The worker stays alive when idle. `process.exit()`, an unhandled error or a signal ends it. Signals terminate it immediately, even if the program has a listener.
- The loader cannot load ES modules or native add-ons (`.node`).
- The program cannot start other programs or open network connections.

Run the comparison from `extension/`. The case using the real `tsserver.js` needs VS Code's sources. Run `npm run setup` in `editor/` as described in [editor setup](../../editor/README.md#build-and-run-the-editor).

```sh
npm run test:node-worker   # runs the same scripts with Node and in a worker, and compares
```
