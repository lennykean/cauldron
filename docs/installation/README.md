# Installation

[Documentation](../README.md)

Open [Cauldron](https://lennykean.github.io/cauldron/) in a regular window of a Chromium-based browser to try the [bundled terminal](../quick-start.md). No installation is needed.

The hosted site serves a prebuilt copy of the editor. This is the static site in the guides below. You can also install the browser extension to keep containers running in the background while the browser stays open. A full local build adds a server on your computer that can fetch images and Git repositories for the editor.

The optional [cauldron-bridge](bridge.md) program lets containers connect to outside servers and lets apps on your computer reach container ports. Some installations also need it for Preview, the editor's built-in view of a web app.

## Choose an installation

| What you want to do | Where to start | Docker Hub | Preview | Git clone and Examples |
| --- | --- | --- | --- | --- |
| Try Cauldron without building it | Open the [hosted site](https://lennykean.github.io/cauldron/) or serve a [Pages archive](#from-a-pages-archive) | Needs the [bridge](bridge.md) | Needs the bridge | No |
| Pull images and keep containers running after closing the editor | Download the [ZIP](https://lennykean.github.io/cauldron/cauldron-extension.zip) and install the unpacked [browser extension](extension.md) on Chromium 137 or later | Direct access | Needs the [bridge](bridge.md) | Direct access |
| Develop Cauldron or use Preview without a bridge | [Local build](#from-a-source-checkout) on macOS or Linux | Via the local server | Via the local server | Via the local server |

On the hosted site, [Linux (built in)](../using/environments.md#start-with-built-in-linux) works without a registry. For templates marked **Needs a download**, connect [cauldron-bridge](bridge.md) to pull the missing images. The [extension](extension.md) and full local build can pull these images directly.

The [Examples gallery](../using/compose.md#using-the-examples-gallery) downloads Compose files from GitHub. On the hosted site, paste a [Compose file](../using/compose.md#run-your-own-file) and use the bridge to download its images. The static site has no server to fetch Git repositories for the editor.

A full local build can fetch repositories through its Git proxy. In the extension, Cauldron can ask the browser to fetch supported web requests through [Scry](../how-it-works/network.md#scry) when the bridge is off.

Some VS Code extensions display pages called [webviews](../../editor/README.md#editor-limitations) inside the editor. Use the full local build if a webview needs to show a server running in a container or use browser storage. On static sites and in the browser extension, these views can also miss files their scripts load later with `import` or `fetch`.

## Where your session lives

On the web, keep the [tab that hosts the engine](../how-it-works/workspace.md) open. Closing or reloading it interrupts programs across connected tabs. The extension runs the engine in the background, although [shells in other containers](extension.md#open-the-editor) can end when the editor closes. Quitting the browser stops containers in all three installations.

To find environments and Cauldron Home again, return to the [original site and port or extension](../using/saving.md#where-files-are-saved) in the same browser profile. Installing the extension leaves your site data in place.

To move environments between installations, see [Moving work between installations](../using/saving.md#moving-work-between-installations) before replacing local data.

## From a Pages archive

A Pages archive lets you serve your own copy of the static site. It has the same requirements for Docker Hub and Preview as the hosted site, even if you serve it on your computer.

Look for `cauldron-pages.tar.gz` in the assets of a [GitHub release](https://github.com/lennykean/cauldron/releases) or use the archive from your host. Extract it into a new folder named `cauldron-pages`. To run Cauldron without a local server, use the included `cauldron-extension.zip` to load the [browser extension](extension.md#load-the-extension).

To serve the site locally, put the extracted folder containing `index.html` beside a Cauldron checkout. With Node.js 25 or later, run this command from the repository root. No build is required.

```sh
node server/serve.ts ../cauldron-pages --port 8100 --no-bridge
```

Open the address the server prints. The page may reload once while it starts its service worker. Keep the server running while you use the page. Press Ctrl+C in the server terminal to stop it.

## From a source checkout

A full local build gives the editor a local server for Docker Hub, Git and Preview. To build and start it for the first time, follow the [build setup](../development/README.md) for your platform, including the Docker context. You need Node.js 25 or later with npm, native build tools, WABT and Docker. On macOS the build also uses Colima.

Run this command from the repository root.

```sh
tools/try.sh
```

The script builds Cauldron, starts the local server and opens the editor in your default browser. If your default browser isn't Chromium-based, open the printed address in one that is.

For subsequent starts, run the server from the same directory.

```sh
node server/serve.ts
```

The [local server](../../server/README.md) serves `editor/dist/web` and starts the built copy of `cauldron-bridge` by default. Keep the same address and port to return to your saved work.

## Optional components

- Use the [browser extension's side panel](extension.md#open-the-editor) to manage containers and open its editor.
- To reach published ports from desktop apps or use SSH from a container, connect [cauldron-bridge](bridge.md) on the computer running the browser. For a web app, check the port in [Preview](../using/networking.md#open-preview).

---

[Quick start](../quick-start.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
