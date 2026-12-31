# Install the Cauldron browser extension

[Documentation](../README.md) / [Installation](README.md)

The Cauldron browser extension allows the container engine to run in the background as long as the browser is open. You can close the editor and check on running containers from the browser's side panel.

The extension requires Chromium 137 or later.

## Get the ZIP

Download [cauldron-extension.zip](https://lennykean.github.io/cauldron/cauldron-extension.zip).

You can also get the ZIP on the [hosted site](https://lennykean.github.io/cauldron/). Open **Cauldron Settings** > **Storage and startup** and choose **Download ZIP** under **Browser extension**.

If you already have `cauldron-extension.zip` from a [Pages archive](README.md#from-a-pages-archive) or a local build (`editor/dist/web/`), you can use that copy.

## Load the extension

1. Extract `cauldron-extension.zip` into a folder you can leave in place. The browser loads Cauldron from this folder, so keep it after installation.
2. Open your browser's extensions page. In Chrome, enter `chrome://extensions` in the address bar. In Edge, use `edge://extensions`. In Brave, use `brave://extensions`.
3. Turn on **Developer mode** and select **Load unpacked**.
4. Choose the extracted folder that contains `manifest.json`.

Cauldron should now appear in your extensions list. If the browser reports a missing manifest, check that `manifest.json` is directly inside the folder you selected.

The [extension](../../extension/panel/wxt.config.ts) requests access to all HTTP and HTTPS sites so it can pull images from registries and make web requests for containers. The [editor](../../editor/page/manifest.json) also requests permission to read the clipboard.

## Open the editor

1. Open the browser's **Extensions** menu in the toolbar and select **Cauldron**.
2. In the side panel, select **Open Editor**. This opens the extension's own editor, which has separate storage from the hosted site.
3. On a fresh installation, choose **Open Terminal** under **Get started**. Look for `cauldron-terminal` running in the side panel.

<img src="../screenshots/extension-panel.png" width="360" alt="The side panel lists cauldron-terminal as running and shows the Open Editor button at the top right." />

You can close the editor tab and use **Open Editor** to reconnect to the bundled shell while the engine and container are running. Finish jobs in [shells opened in other containers](../using/editor.md#choosing-a-terminal) before closing the tab. Those shells can end when the tab closes.

The extension can pull images directly from Docker Hub. Try running [nginx](../using/containers.md#pull-and-run-an-image). To open its welcome page in [Preview](../using/networking.md#open-preview), connect [cauldron-bridge](bridge.md).

## If you started on the hosted site

The hosted site and the extension keep separate environments. **Detected** in the site's settings means the extension is installed. Open the editor from the extension's side panel to use its engine.

If the bridge is connected to the hosted site, reconnect it using the extension's [bridge command](bridge.md#switch-between-the-site-and-the-extension) before you open Preview.

To move environments from the hosted site to the extension, follow [Moving work between installations](../using/saving.md#moving-work-between-installations).

---

[Installation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
