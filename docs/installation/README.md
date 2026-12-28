# Installation

[Documentation](../README.md)

Cauldron runs the editor and the container engine in Chrome or Brave. If you have a source checkout, [build and open Cauldron locally](#from-a-source-checkout). Otherwise, get the site address or a [Pages archive](#from-a-pages-archive) from whoever hosts Cauldron for you.

Open the site in a regular window. In **Containers**, select **Open Terminal** under **Get started** to [try the bundled shell](../quick-start.md). It works without a registry.

## Choose an installation

Use a static site to try the shell or [run a container with a volume](../using/containers.md#run-a-container-and-keep-a-file). For Docker Hub images, use the extension or a full local build. The optional [cauldron-bridge](bridge.md) program connects containers to applications on your computer.

| Installation | Where the engine runs and saves work | Images and Git | Preview |
| --- | --- | --- | --- |
| Static site or [Pages archive](#from-a-pages-archive) | One web tab hosts the engine. The browser saves files for that site. | Bundled images work. External registries are unavailable. There is no Git proxy. | Requires a separate bridge. |
| [Full local build](#from-a-source-checkout) | One web tab hosts the engine. The browser saves files for the local site and port. | The local server provides registry and Git HTTPS proxies. | Works through the local server even with the bridge off. |
| [Chrome extension](extension.md) (Chromium 137 or later) | The extension has its own storage. Closing the editor and side panel leaves the engine running, but [some shells can end](extension.md#open-the-editor). | Direct registry access. With the bridge off, [Scry](../how-it-works/network.md) handles supported Git HTTPS requests through the browser. | Requires a separate bridge. |

Some VS Code extensions display pages called [webviews](../../editor/README.md#editor-limitations) inside the editor. Use the full local build if a webview needs to show a server running in a container or use browser storage. On static sites and in the Chrome extension, these views can also miss files their scripts load later with `import` or `fetch`.

Keep the [web tab that hosts the engine](../how-it-works/workspace.md) open while jobs run. Closing or reloading it interrupts programs in connected tabs. Quitting the browser stops containers in all three installations.

To find projects and Cauldron Home again, return to the [original site and port or extension](../using/saving.md#where-files-are-saved) in the same browser profile. Installing the extension leaves your site data in place.

Before [moving projects with a backup](../using/saving.md#moving-work-between-installations), keep the original browser data and copy important Home files separately. Saved logins, variables and protected Home files need the original installation's browser key even if you set a password. Restoring a backup replaces the destination's data.

## From a Pages archive

Extract `cauldron-pages.tar.gz` into a new folder named `cauldron-pages`. To run Cauldron without a local server, use the included `cauldron-extension.zip` to [load the browser extension](extension.md#load-the-extension).

To serve the site locally, put the extracted folder containing `index.html` beside a Cauldron checkout. With Node.js 25 or later, run this command from the repository root. No build is required.

```sh
node server/serve.ts ../cauldron-pages --port 8100 --no-bridge
```

Open the address the server prints. The page may reload once while it starts its service worker. Keep the server running while you use the page. Press Ctrl+C in the server terminal to stop it.

Serving the archive locally leaves the static site limits in place.

## From a source checkout

A first build needs Node.js 25 or later with npm, native build tools, WABT and Docker. On macOS it also uses Colima. Follow the [build setup](../development/README.md) for your platform, including the Docker context. Then run this command from the repository root.

```sh
tools/try.sh
```

The script builds Cauldron, starts the local server and opens the editor in your default browser. If the editor didn't open in Chrome or Brave, open the printed address in one of them.

For subsequent starts, run the server from the same directory.

```sh
node server/serve.ts
```

The [local server](../../server/README.md) serves `editor/dist/web` and starts the built copy of `cauldron-bridge` by default. Keep the same address and port to return to your saved work.

## Optional components

- Use the [browser extension's side panel](extension.md#open-the-editor) to manage containers and open its editor.
- To reach published ports from desktop apps or use SSH from a container, [connect cauldron-bridge](bridge.md) on the computer running the browser. See [Open Preview](../using/networking.md#open-preview) for port checks.

---

[Quick start](../quick-start.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
