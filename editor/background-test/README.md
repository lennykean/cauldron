# Chrome workers after the last window closes

These Windows tests measure worker activity after Chrome's last window closes and record events when Chrome exits. They use a test extension in a temporary Chrome profile. They do not start Cauldron containers or verify that a checkpoint completes during shutdown.

For Cauldron's actual behavior, see [Editor and terminals](../../docs/how-it-works/workspace.md) and [engine ownership across tabs](../README.md#engine-ownership-across-tabs). On the web, closing the owning tab interrupts programs across connected tabs. Before closing that tab or quitting Chrome, save changes in every tab, choose [**Suspend**](../../docs/using/saving.md#suspending-and-resuming) and wait for **Suspended**. If the checkpoint fails, keep the tabs open.

## Run the tests

On Windows, install Node.js 24 or later with npm. Open PowerShell at the root of the main checkout. Run `New-Item -ItemType Directory -Force .cache/editor` to create the [shared directory](../scripts/paths.mjs) where the tests create temporary profiles. In `editor/`, run `npm ci` to install dependencies.

With x64 Node.js on Windows, the [Chrome launcher](../../tools/chrome.ts) downloads Chrome for Testing if needed. With arm64 Node.js, set `CAULDRON_CHROME` to the path of a compatible Chrome for Testing executable.

Run these commands from `editor/`. The [PowerShell launcher](hidden-desktop.ps1) opens real Chrome windows on a hidden desktop for the first two tests.

| Command | Check |
|---|---|
| `npm run test:background` | [Measure worker activity](run.mjs) with the window closed for 70 seconds. |
| `npm run test:quit` | [Check whether a tab can delay Menu > Exit](guard.mjs). |
| `npm run test:shared-memory` | [Share memory](../tests/shared-memory.test.mjs) between an extension page and a worker in an offscreen page. |

## Worker activity without a window

An offscreen page starts a worker that writes to a file ten times a second. The test closes the last window and then opens a new one. Compare `ticksWhileClosed` and `longestGapWhileClosed` with `workerStarts` to distinguish a pause from a restart. The test program also receives a message every second, independently of browser storage.

## Chrome shutdown events

The background test uses **Menu** > **Exit** by default. Run `npm run test:background -- --quit session` to simulate Windows session-ending messages. It does not sign out of Windows. Check `heardLiveDuringQuit` for events received during shutdown and `lastTickInFile` for the last write recovered after relaunch.

The quit test clicks in a tab, requests **Exit**, waits ten seconds before answering the browser's confirmation prompt and tracks worker activity during that interval.

## Shared memory

The extension page waits for the worker's first reply before sending a `SharedArrayBuffer` through the message port. The test uses `Atomics.notify` to wake the worker and checks the value it reads. A separate check verifies that a sandboxed page cannot receive the buffer.
