# Browser extension

[Documentation](../README.md) / [Installation](README.md)

The Chrome extension runs Cauldron's engine in the background in Chrome or Brave. You can start a container from the side panel and open its files in the editor. Closing both views leaves the engine running. Quitting the browser stops the containers.

**Detected** on a Cauldron site means the extension is installed. The site still uses its own engine and storage. Use [Open Editor](#open-the-editor) in the side panel to work in the extension. To retrieve projects or Cauldron Home from the site, return to its original address and browser profile.

Before [moving projects to the extension](../using/saving.md#moving-work-between-installations), keep the site data and copy important Home files separately. A password alone cannot recover protected Home files in the extension. Sign in again and add your variables there.

## Get the ZIP

If you have `cauldron-extension.zip` from a [Pages archive](README.md#from-a-pages-archive), skip to [Load the extension](#load-the-extension).

1. On the Cauldron site, select the gear at the bottom left, then **Cauldron Settings**.
2. Select **Environment**. Under **Browser extension**, select **Download ZIP**.

If you see **Detected**, [open the editor](#open-the-editor). If you see **Download unavailable**, a full local build also includes the ZIP in `editor/dist/web`.

## Load the extension

Use a version of Chrome or Brave based on Chromium 137 or later.

1. Extract `cauldron-extension.zip` into a folder you can keep in place.
2. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Turn on **Developer mode**. Select **Load unpacked** and choose the folder that contains `manifest.json`.

### Check detection on the site (optional)

Reloading the web tab that hosts the engine interrupts programs across connected tabs. The browser may still be saving files after a command finishes. Save your work in every tab. On the original site, open the gear menu and choose [**Suspend**](../using/saving.md#suspending-and-resuming). Wait for **Suspended**. If the checkpoint fails, skip the reload.

Reload the original site in the same browser profile. If **Suspended** appears, read any warning and select **Resume**. Once the editor opens, go to the gear menu and select **Cauldron Settings** > **Environment** to check for **Detected**.

![In Cauldron Settings, Environment shows Detected next to Browser extension.](../screenshots/extension-detected.png)

## Open the editor

Select **Cauldron** from the browser's **Extensions** menu in the toolbar. In the side panel, select **Open Editor**. On a fresh installation, select **Open Terminal** under **Get started** in the editor. The panel lists `cauldron-terminal` as running.

If you [chose another container from the terminal menu](../using/editor.md#choosing-a-terminal), finish any jobs in that shell before closing the editor. The shell can end even while its container keeps running.

Here the editor tab is closed and `cauldron-terminal` is still running. While the same engine and container stay up, **Open Editor** can reconnect to this bundled shell.

<img src="../screenshots/extension-panel.png" width="360" alt="The side panel lists cauldron-terminal as running and shows the Open Editor button at the top right." />

Next, [create a Node.js project](../using/environments.md#creating-a-nodejs-project). For web apps, [connect cauldron-bridge](bridge.md) to use Preview. To add tools to VS Code, see [Installing VS Code extensions](../using/editor.md#installing-vs-code-extensions).

---

[Installation](README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
