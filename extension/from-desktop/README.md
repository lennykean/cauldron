# Built-in VS Code task and launch extensions

The [editor](../../docs/how-it-works/workspace.md) uses VS Code's desktop extensions to list npm, Gulp, Grunt and Jake tasks in **Run Task** and open a server's page with `serverReadyAction` in `launch.json`. These features are missing from the standard web workbench. [`src/extension.ts`](src/extension.ts) connects the [Node.js modules](../node-api) to the active container before loading the original extension code. Running a task uses the environment's tools there.

After [editor setup](../../editor/README.md#build-and-run-the-editor), run these commands in `extension/`. Replace `<folder>` with the output directory.

```sh
node from-desktop/build.ts <folder>   # one second. The result is a folder with each extension
npm run test:from-desktop
```

## Inputs from the environment

Task names, settings and URLs can come from the repository you open. [`vscode.ts`](src/vscode.ts) checks what those tasks can ask VS Code to do.

- Each task argument is quoted, even a script name like `$(…)` with no spaces.
- For settings with a list of allowed values in `package.json`, other values count as unset. An environment can select `pnpm` for `npm.packageManager`.
- `serverReadyAction` can open an environment page directly. External pages require confirmation and Cauldron's own pages are blocked.
- npm looks up package descriptions and versions by running [curl](src/request.ts) in the container, so the requests use the environment's network.

Gulp, Grunt and Jake task detection is off by default. Only the user can enable it. With the defaults, listing tasks does not execute environment code. Starting a task runs its command in the container. Environment startup is separate and can run commands from [`.cauldron`](../../docs/cauldron-file.md#dev-container-settings) or infer setup commands such as `npm install` from environment files.

[`bad-project.test.mjs`](../../editor/tests/bad-project.test.mjs) covers these cases in the editor.

## Add a desktop extension

Add the extension name to [`names.ts`](names.ts). This is sufficient if [node-api](../node-api/README.md#nodejs-api-compatibility) supports the required Node.js APIs. [`run-task.test.mjs`](../../editor/tests/run-task.test.mjs) checks an npm script and a TypeScript build in an environment. Run `npm run test:tasks` from `editor/` for the browser tests.
