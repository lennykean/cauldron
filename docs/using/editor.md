# Editing and debugging

[Documentation](../README.md) / [Using Cauldron](README.md)

In Cauldron's VS Code editor, you can run and debug your code with the tools installed in your [development container](environments.md). Explorer shows the files mounted in that container. The terminal and debugger work with those same files.

To see how they fit together, you'll write a small JavaScript program, run it in the terminal and use a breakpoint to watch it add three numbers.

If you're already working on your own code, see [terminal options](#choosing-a-terminal), [Git](#reviewing-changes-in-git) or [VS Code extensions](#installing-vs-code-extensions).

## Running a file

This example uses a [Node.js environment](environments.md#creating-a-nodejs-environment) named `shop`. Create it now if you haven't already, then open it in the editor.

Check the terminal tab for `shop-dev`, the name of the development container. Run `pwd` there. You should see `/workspaces/shop`, the folder that's open in Explorer.

In **Explorer**, create `sum.js` at the top of the `shop` folder. Enter the following code and save with `Ctrl+S` or `Cmd+S` on macOS.

```js
const list = [1, 2, 3];
let sum = 0;
for (const number of list) {
  sum += number;
}
console.log('The sum is', sum);
```

In the same terminal, run `node sum.js`. The copy of Node.js installed in `shop-dev` reads your file and prints `The sum is 6`.

## Inspecting a variable

The script prints only the final sum. To see which number it adds each time through the loop, run [`sum.js`](#running-a-file) again under the debugger. Cauldron starts Node.js in `shop-dev` and shows you the variables in the editor.

1. In `sum.js`, click to the left of line 4, `sum += number`, to set a breakpoint.
2. With the file active, press `F5`. The program pauses before adding the first number. In **Run and Debug**, look under **Variables**. Expand **Block** if needed. The value of `number` is `1`.

   ![The debugger paused at line 4 of sum.js with number equal to 1 in Variables.](../screenshots/debug-shop.png)

3. Press `F5` to continue. At the next stop, `number` is `2`.
4. Click the breakpoint to remove it and press `F5` again. The program finishes and prints the sum in the terminal.

Try changing the last number in the list to `4`. Save the file and run `node sum.js` again. The sum should now be `7`.

Cauldron saves `sum.js` in the environment's volume. You can reopen the [environment](environments.md#returning-to-an-environment) later or rebuild its [development container](environments.md#rebuilding-a-development-container) and run the edited script again.

## Choosing a terminal

**New Terminal** (the plus sign) opens another shell in the environment folder. To run a command in a different container, open the arrow next to the plus sign and select a running container. Explorer stays in the original environment. For a server, see [Ports and previews](networking.md).

Finish jobs in a shell opened in another container before closing the editor tab. The shell can end even if the container keeps running. The editor can reconnect to the bundled terminal and the default dev environment shell while their sessions and the [engine](../how-it-works/workspace.md) stay active.

Click a terminal tab to type in that shell. In the tab list, use `Up` or `Down` to select a terminal. Press `Enter` to focus the shell or `F2` to rename the tab.

The **Agent** panel has its own terminals. You can switch between [agent sessions](../automation/agents.md#switch-between-sessions) or end them from that panel.

## Reviewing changes in Git

In an environment with a Git repository, open **Source Control**. It runs Git in the development container, so you can also check the changes with `git status` in the environment terminal.

Select a changed file to compare it with the previous version. Stage the changes you want to include. Check **Staged Changes**, enter a message and select **Commit**. If Git asks for an author, enter the name and email address to record in the commit.

## Installing VS Code extensions

VS Code extensions add features to the editor whether you open Cauldron on the web or through the [Cauldron browser extension](../installation/extension.md). The [VS Code extension host](../how-it-works/workspace.md#vs-code-extension-host) runs installed extension code in a browser worker. The tools an extension uses can run in different places. For example, Cauldron runs the Python language server in a container with your packages and the TypeScript server in a browser worker that reads your source files.

Some VS Code extensions display a webview, a page inside the editor. On the static site and in the Cauldron browser extension, parts of that page may stay blank if its scripts load more files later. The webview also cannot show an app served by the development container. For these features, open the web page served by a [full local build](../installation/README.md#from-a-source-checkout).

Open **Extensions** in an environment and search Open VSX by name or extension ID. Use `@installed` for installed extensions or `@recommended:workspace` for environment recommendations.

Review the publisher and select **Install**. If prompted, choose **Trust Publisher & Install** only if you trust that publisher.

For example, search for `vim` and choose **Vim** from `vscodevim`. After installing Vim, open a text file. The status bar shows `-- NORMAL --`. Press `i` to enter insert mode and `Esc` to return to normal mode.

Before installing a `.vsix` file, check the source, publisher and extension ID in the prompt. **Only in This Environment** controls where the extension is enabled. Even with that choice, a file with the same ID as an installed extension replaces that version in all environments. The new extension can inherit settings and logins saved under the same ID even if you uninstalled the earlier extension.

- **From your computer**, drop the file on the **Extensions** list. **Install** enables the extension across environments.
- **From the environment folder**, right-click the file in **Explorer** and select **Install Extension VSIX**. Choose **Only in This Environment** or **In All Environments**.

To update an extension installed from a file, install the new `.vsix` file.

If an extension shows **Needs an environment**, open an environment from **Containers**. Some extensions need a runtime or language server in the container. Open VSX may also lack a compatible build.

If you see **Parts cannot run in a browser**, the VS Code extension host cannot load a native Node.js add-on (`.node` file). Installing Node.js in the development container won't help. Features that don't need the add-on may still work.

---

[Using Cauldron](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
