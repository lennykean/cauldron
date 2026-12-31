# Git integration for VS Code

In [Source Control](../../docs/using/editor.md#reviewing-changes-in-git), staging a change runs `git` in the same container as the environment terminal. The [editor](../../docs/how-it-works/workspace.md) runs VS Code's Git extension in the browser and sends commands to that container through [container-tools](../container-tools). Both the web page and the browser extension include this integration.

Run the following commands in `extension/` after [editor setup](../../editor/README.md#build-and-run-the-editor). Replace `<folder>` with the output directory. Both commands need VS Code's sources and can run before building VS Code.

```sh
node git/build.ts <folder>   # one second. The result is a VS Code extension
npm run test:git             # 20 seconds, with the `git` of this PC
```

## Node modules and editor integration

[`build.ts`](build.ts) leaves VS Code's sources in `.cache/editor/vscode-VERSION/extensions/git` unchanged. It substitutes browser implementations for Node.js modules and adjusts the manifest for the web, including the empty Source Control view.

| Source | Role |
|---|---|
| `src/node/child_process.ts` | Starts each command in the active container |
| `src/node/fs.ts` | Batches simultaneous requests for entries in one directory |
| `src/node/http.ts` | Supplies the server interface expected by VS Code's desktop helpers, which do not run in the container |
| `src/variables.ts` | Replaces the environment variables for those helpers with Cauldron's |
| `src/vscode-git.d.ts` | Describes the VS Code interfaces checked by the types and tests |

[`src/main.ts`](src/main.ts) also installs editor behavior before activating Git.

| Source | Effect |
|---|---|
| `src/refresh.ts`, `src/overrides.ts` | Schedule refreshes and watch `.git/refs/**` beyond the top-level entries and current upstream ref watched by `DotGitWatcher` |
| `src/edit.ts` | Open an empty commit message in a tab and use a shell command to wait for the edit |
| `src/person.ts`, `src/who.ts` | Ask for missing author details before operations such as a rebase |
| `src/lock.ts`, `src/interrupted.ts` | If an interrupted operation left a lock such as `.git/index.lock` that predates container startup, offer to remove it and retry |

The extension uses the first `git` in `PATH`. If the image has none, development environments include [Cauldron's Git build](../../cli/tools/git) in `/opt/cauldron/bin`.

VS Code's desktop helpers for passwords and commit messages live outside the container, so the extension omits their terminal variables. On the full local server, a terminal `git push` to a [supported HTTPS remote](../../docs/logins.md#git-over-https) can trigger a [Cauldron login prompt](../logins). The static site lacks the Git proxy. In the browser extension, Git uses its usual authentication.

## Source Control refresh times

One refresh runs `git status`, `git for-each-ref` twice and `git config`. Desktop VS Code waits a second after the last change and pauses for five seconds after a refresh. The web build adjusts the pause based on the previous refresh duration. Earlier measurements show how long a change in the container took to appear in Source Control.

| Files in the repository | `git status` | From a change in the container to the screen |
|---|---|---|
| 100 | 10 to 16 ms | 235 to 260 ms |
| 1,000 | 18 to 45 ms | 242 to 285 ms |
| 10,000 | 60 to 83 ms | 294 to 312 ms |

These measurements used Chromium on an M-series Mac under high load and Git 2.47 from Alpine's image. The first refresh took up to 0.5 s longer.

## Desktop Git for installed extensions

An installed extension such as GitLens can request Git in its own [worker](../../docs/how-it-works/workspace.md#vs-code-extension-host). When the editor loads VS Code's desktop Git extension there, the web build stays inactive. See [built-in extension dependencies](../../editor/README.md#built-in-extension-dependencies).

The manifest field `cauldron.inOurPlace` disables Git's integrated password prompt and terminal variables. The same limits on HTTPS login prompts apply here. Cauldron asks for an author before relevant commands and saves a commit message before closing its tab. The desktop extension uses its own refresh delays. In earlier tests, terminal changes appeared after 1.3 seconds or up to five seconds after a recent refresh.

## Tests

In `extension/`, `test/vscode-tests.test.ts` runs upstream tests against the host computer's `git` and the replacement modules. It omits cases that require a window. `test/node.test.ts` compares the replacements with Node.js.

In `editor/`, [`tests/git.test.mjs`](../../editor/tests/git.test.mjs) covers branching, editing, partial staging, committing, publishing, stashing, pulling, conflict resolution, pushing and rebasing. Use `NEXT_TO=vscode.git npm run test:git` or `NEXT_TO=vscode.git npm run test:push` for desktop Git. `NEXT_TO=/path/NAME.vsix` selects an extension that requests Git itself.

## Update VS Code

After a VS Code update, rebuild the Git extension. The build identifies any additional Node.js modules it needs.
