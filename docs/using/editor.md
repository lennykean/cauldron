# Editing and debugging

[Documentation](../README.md) / [Using Cauldron](README.md)

In a dev environment, **Explorer** and the project terminal use the same folder. Save a file in the editor and you can run it immediately with the tools in the container.

## Running a file

Open the [Node.js dev environment named `shop`](environments.md#creating-a-nodejs-project). In the `shop-dev` terminal, run `pwd` and check that it prints `/workspaces/shop`.

In **Explorer**, create `sum.js` at the top of the `shop` folder. Enter the following code and save with `Ctrl+S` or `Cmd+S` on macOS.

```js
const list = [1, 2, 3];
let sum = 0;
for (const number of list) {
  sum += number;
}
console.log('The sum is', sum);
```

In the same terminal, run `node sum.js`. Node.js from the container image reads the file you saved in the project volume and prints `The sum is 6`.

Continue with the [debugger](#inspecting-a-variable) or [rebuild the development container](environments.md#rebuilding-a-development-container) to check that the saved file survives.

## Inspecting a variable

Cauldron includes a JavaScript debugger. For this example, `F5` starts Node.js in `shop-dev` and lets you inspect the program from the editor without installing any packages.

1. In `sum.js`, click to the left of line 4, `sum += number`, to set a breakpoint.
2. With the file active, press `F5`. The program pauses before adding the first number. In **Run and Debug**, look under **Variables**. Expand **Block** if needed. The value of `number` is `1`.

   ![The debugger paused at line 4 of sum.js with number equal to 1 in Variables.](../screenshots/debug-shop.png)

3. Press `F5` to continue. At the next stop, `number` is `2`.
4. Click the breakpoint to remove it and press `F5` again. The program finishes and prints the sum in the terminal.

Change the last number in the list to `4`, save and run `node sum.js` again. The sum is now `7`. When you [return to the project](environments.md#returning-to-a-project), open `sum.js` in **Explorer** to see the saved change.

## Choosing a terminal

**New Terminal** (the plus sign) opens another shell in the project folder. To run a command in a different container, open the arrow next to the plus sign and select a running container. The editor stays in `shop`. For a server, see [Ports and previews](networking.md).

Finish jobs in a shell opened in another container before closing the editor tab. The shell can end even if the container keeps running. The editor can reconnect to the bundled terminal and the default dev environment shell while their sessions and the [engine](../how-it-works/workspace.md) stay active.

Click a terminal tab to type in that shell. In the tab list, use `Up` or `Down` to select a terminal. Press `Enter` to focus the shell or `F2` to rename the tab.

The **Agent** panel has its own terminals. See [switching and ending agent sessions](../automation/agents.md#switch-between-sessions).

## Reviewing changes in Git

In a project with a Git repository, open **Source Control**. It runs Git in the project container, so you can also check the changes with `git status` in the project terminal.

Select a changed file to compare it with the previous version. Stage the changes you want to include. Check **Staged Changes**, enter a message and select **Commit**. If Git asks for an author, enter the name and email address to record in the commit.

## Installing VS Code extensions

VS Code extensions add features to the editor whether you open Cauldron on the web or through the [Cauldron Chrome extension](../installation/extension.md). The [VS Code extension host](../how-it-works/workspace.md#vs-code-extension-host) runs installed extension code in a browser worker. Programs it starts, such as language servers, run in the project container.

Some VS Code extensions display a **webview**, a page inside the editor. On the static site and in the Cauldron Chrome extension, parts of that page may stay blank if its scripts load more files later. The webview also cannot show an app served by the project container. For these features, open the web page served by a [full local build](../installation/README.md#from-a-source-checkout).

Open **Extensions** in a project and search Open VSX by name or extension ID. Use `@installed` for installed extensions or `@recommended:workspace` for project recommendations.

Review the publisher and select **Install**. If prompted, choose **Trust Publisher & Install** only if you trust that publisher.

For example, search for `vim` and choose **Vim** from `vscodevim`. After installing Vim, open a text file. The status bar shows `-- NORMAL --`. Press `i` to enter insert mode and `Esc` to return to normal mode.

Before installing a `.vsix` file, check the source, publisher and extension ID in the prompt. **Only in This Project** controls where the extension is enabled. Even with that choice, a file with the same ID as an installed extension replaces that version **in all projects**. The new extension can inherit settings and logins saved under the same ID even if you uninstalled the earlier extension.

- **From your computer**, drop the file on the **Extensions** list. **Install** enables the extension across projects.
- **From the project folder**, right-click the file in **Explorer** and select **Install Extension VSIX**. Choose **Only in This Project** or **In All Projects**.

To update an extension installed from a file, install the new `.vsix` file.

If an extension shows **Needs a project**, open a project from **Containers**. Some extensions need a runtime or language server in the container. Open VSX may also lack a compatible build.

If you see **Parts cannot run in a browser**, the VS Code extension host cannot load a native Node.js add-on (`.node` file). Installing Node.js in the project container won't help. Features that don't need the add-on may still work.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
