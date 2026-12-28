# TypeScript and JavaScript language support in containers

Cauldron builds its default TypeScript extension from VS Code's desktop sources. In a [container workspace](../../docs/how-it-works/workspace.md), the extension provides completions, definitions and diagnostics for JavaScript and TypeScript. It follows links into pnpm stores and other workspace packages, including files outside the open folder. VS Code's browser version would report those packages as missing.

An installed extension such as Vue can request TypeScript as a [built-in dependency](../../editor/README.md#built-in-extension-dependencies). After approval and **Restart Extensions**, VS Code's original TypeScript extension runs alongside it in the [host for installed extensions](../../docs/how-it-works/workspace.md#vs-code-extension-host). This replaces Cauldron's build. If you disable or remove the last extension that needs TypeScript, Cauldron's build returns at the next start.

In Cauldron's build, [`src/extension.ts`](src/extension.ts) starts `tsserver.js` in a [browser worker](../node-worker). The server reads `node_modules` and other files in the active container through [sync-files](../sync-files). The container needs no Node.js installation for these editor features. [Running a project script](../../docs/how-it-works/programs.md) uses the tools in the container.

[`build.ts`](build.ts) bundles VS Code's sources with five [replacement modules](src) and raises the extension version so VS Code selects it over the web version with the same ID. The build compresses TypeScript into one file. The server and editor see it at `/vscode/extensions/node_modules/typescript`. Programs in the container cannot see this copy.

## Desktop compatibility and limitations

These limits apply to Cauldron's build.

- `typescript.disableAutomaticTypeAcquisition` defaults to `true`. Automatically fetching missing type declarations would require npm.
- The server can only resolve packages in the active container. A package installed solely in another service is invisible to it.
- TypeScript 7 has no `tsserver.js`. Projects using it fall back to VS Code's bundled server (TypeScript 6.0.3 in the tested build).
- Editing a dependency in place inside `node_modules` does not refresh diagnostics. Replacing the file by renaming it or deleting and recreating it does. In-place edits to linked workspace packages also refresh diagnostics.
- In a project with 31,500 files in `node_modules`, the first answer took about a third to a half longer than with a single watcher for the whole project.

**Run Task** can start a [project npm script](../from-desktop) or a TypeScript build if the project has the required tools. [`run-task.test.mjs`](../../editor/tests/run-task.test.mjs) checks both. For the language server test, follow the [editor setup](../../editor/README.md#build-and-run-the-editor).

```sh
npm run test:typescript   # in editor/, in Chromium with the real machine. First: npm run build:page
```
