# Saving and restoring state

Saving `sum.js` writes the file to the project volume. It takes a separate **checkpoint** to continue a program that was reading it. If the file changes after that checkpoint, restoring old process memory could leave the program working with an obsolete copy of the file. Cauldron checks the disk before resuming.

| Operation | State it keeps | Lifetime |
|---|---|---|
| [File save](how-it-works/files.md) | The contents at the target path | Follows the container, volume or other mount |
| [Suspend and Resume](#suspend-and-resume) | The running session, including engine and process state, matched to the saved disk | Local to this installation, subject to startup checks |
| [Backup and restore](#backup-and-restore) | Containers, volumes, images, Home and VS Code settings | Downloaded archive. Protected Home requires the original browser key. |
| [Runtime moment](#moments) | A snapshot of the runtime and its disk history | Inside one running instance, while space permits |

For steps in the editor, see [Saving work and restoring a backup](using/saving.md). For unsaved text, see [editor draft recovery](#editor-draft-recovery).

## Suspend and Resume

A checkpoint ties one version of the running programs to a particular state of their files. **Suspend** covers all containers in the engine. Individual containers that were already paused stay paused on Resume. [Automatic checkpoints](using/saving.md#automatic-checkpoints) use the same format but let work continue after capture.

### Startup checks

A tab joins a live engine if one exists. Otherwise, the [website or extension](../editor/web/suspend-policy.ts) checks [local state](../core/web/probe.ts) before starting any programs. **Suspended** on return can mean that the engine is waiting for a decision even when there is no usable checkpoint.

| State | Action |
|---|---|
| First use | Opening the editor starts a fresh environment. Installing the extension alone leaves it stopped. |
| Cauldron explicitly stopped | Wait for **Start**, even if **Resume on startup** is enabled. |
| Matching checkpoint | Offer **Resume**. With **Resume on startup**, resume on a return to the site or at browser startup for the extension. |
| Missing, damaged or incompatible checkpoint | Warn that **Resume** restarts programs from saved files. Wait for confirmation. |
| Disk changed since capture | Keep the current files. Warn that **Resume** restarts programs with newer files. Wait for confirmation. |

A restart from files uses the engine's ordinary startup rules. Shell state and running commands are lost. The [startup check](../core/web/startup.ts) repeats under the engine lock. If the checkpoint or warning changes, a previous confirmation cannot authorize a different restart. A handoff between web tabs, extension update or background worker wake does not trigger automatic Resume.

### Writing a checkpoint

1. [Editor views](../editor/web/checkpoint-backups.ts) confirm the versions of their unsaved drafts. The checkpoint records references to the drafts in local browser storage. A draft remains separate from the file programs read.
2. [The engine](../core/crates/wci-core/src/suspend.rs) waits up to a second for active requests to finish. A busy engine can refuse manual Suspend or skip an automatic checkpoint. An automatic checkpoint can also skip an unchanged session.
3. [The runtime](../machine/src/moments.ts) pauses guest threads. A running native WebAssembly (Wasm) command, including the bundled `cauldron` command, prevents a checkpoint because part of its state is on the browser's stack. Emulated arm64 and x86-64 programs keep that state in memory.
4. The disk worker flushes writes. It captures a [disk index](../machine/src/disk-snapshot.ts) of container and ordinary volume stores in 1 MiB blocks, reusing verified blocks from earlier checkpoints. The runtime drops clean cache pages and copies kernel, process and shared memory. The engine records containers, active commands, networks, volumes, projects and editor backup references, then flushes its journal and logs.
5. The [checkpoint store](../machine/src/checkpoint-store.ts) verifies the data before publishing a commit record. A generation number identifies this complete set. Older generations remain until the replacement commits. Manual Suspend keeps programs frozen through publication. A periodic checkpoint lets them run while the worker finishes writing.

### Restoring a checkpoint

Resume checks the [format and builds](../machine/src/checkpoint-format.ts) of the kernel, emulators and engine, the checkpoint data and the [disk identity and contents](../machine/src/disk-generation.ts). A write after capture can invalidate the checkpoint even if the file size stays the same. These checks prevent restoring stale database memory over newer database files.

The runtime reloads memory with guest workers held. It reopens the stores with the [current disk limit](machine.md#disk-usage-and-limits). The engine validates the saved state and reconnects each live program by run number and process ID before releasing the workers. A missing program prevents Resume. Connections to the outside must be reestablished.

See the [engine tests](../core/crates/wci-core/tests/suspend.rs) for refused restores, paused containers and terminal input, and the [extension tests](../extension/panel/test/resume.test.ts) for changes between a warning and confirmation.

## Backup and restore

[Backup and restore…](using/saving.md#downloading-a-backup) opens from **Cauldron Settings** > **Environment**, **Space** or the Command Palette. If the editor fails to start, [**Backup and restore…** beside **Try Again**](using/saving.md#recovering-files) opens the same [standalone page](../editor/web/everything.ts) without starting the engine. It needs exclusive access to the disk. The [Chrome extension](../extension/panel/src/entrypoints/everything/main.ts) stops its background engine first and uses the same backup page. Another open editor can block replacement.

The [backup worker](../editor/web/everything-worker.ts) builds a gzip-compressed tar archive. A [service worker](../editor/web/everything-stream.ts) streams the download so the page need not hold a second full copy. The extension uses its own service worker. This path also works without `showSaveFilePicker` in Brave.

| Entry | Contents |
|---|---|
| `files/` | The engine's portable stores, including containers, images, volumes and Cauldron Home |
| `databases.json`, `local-storage.json` | Serializable browser data, including VS Code settings and state |
| `about.json` | Format version, creation date, file count and uncompressed byte count |

On the website, use a dedicated origin. Apps with the same protocol, host and port share `localStorage` and IndexedDB, even at different URL paths. The archive can contain their data. Restoring it can replace data those apps still need.

- [Local storage](../editor/web/portable-settings.ts) includes all entries except keys beginning with `cauldron-editor-cleanup:`. Restore clears the destination origin's `localStorage` before writing the saved entries.
- [IndexedDB](../editor/web/databases.ts) export reads named databases and skips records whose values the `canBeText` filter rejects, such as browser keys and blobs. Restore replaces a database of the same name if the archive contains records or explicitly marks it empty. It skips databases whose records were all omitted. If a destination database selected for replacement contains a value the same filter rejects, the restore check fails.

Local Suspend checkpoints, their editor backup store, startup and checkpoint settings, agent preferences and the browser key for logins stay out of the archive. Cauldron regenerates translated code. Credentials in ordinary files remain readable.

The engine [encrypts saved logins and variables](../core/crates/wci-core/src/logins/mod.rs) with a [browser key](../core/web/key-browser.ts) specific to the installation. A password or passkey adds a second layer of protection. The worker copies the encrypted records as they are. When loading the restored records, the engine needs the original key before it can request a password.

The login records also hold the key for [protected Cauldron Home files](../core/crates/wci-core/src/logins/lock.rs). Without it, the engine can remove the restored encrypted volume when it first [opens Home](../core/crates/wci-core/src/own.rs). An unencrypted Home volume remains readable. [Keep personal files separately](using/saving.md#moving-work-between-installations) and retain the original installation.

Inspection unpacks the archive to `coming` alongside the existing disk. The worker checks entries, counts, sizes and metadata before offering replacement. Rejection at this stage leaves the current installation intact. **Replace local data** replaces the engine folder and VS Code settings and deletes local Suspend checkpoints. An interrupted replacement leaves a marker so the next page can [continue the restore](using/saving.md#restoring-a-backup).

[Website backup tests](../tests/story/everything.ts) cover an active database and another browser. The [extension test](../extension/panel/test/everything.test.ts) changes a stored note before restoring it.

## Moments

A **moment** is an internal snapshot used by the runtime. [`Machine.save`](../machine/src/moments.ts) keeps a full copy of the used memory for each moment and records the corresponding point in disk history. `restore` returns to that point. `forget` releases the snapshot. The [browser engine API](docker-api.md#saved-states-and-recovery) does not expose these snapshots.

The kernel raises the pause flags and waits for every thread. Computing threads can respond within microseconds. Waiting calls must wake up first. A wait for threads to come to rest times out after 10 seconds. If that happens during capture, the runtime abandons the save and continues. A Wasm loop that never calls the kernel can cause this timeout.

Once the threads are at rest, the disk worker begins tracking changes. Process workers copy their used memory ranges in parallel while the kernel thread copies kernel and shared memory. The workers then continue. See [Saving and restoring machine state](machine.md#saving-and-restoring-machine-state) for the exact order.

### Disk

[`StoreMoments`](../machine/src/stored-files.ts) connects the kernel thread to [disk history](../machine/src/store-history.ts). The store files always contain the current state.

- Before the first overwrite of a 4 KiB block since the last moment, the worker copies the old block to `moments.data`. Growth needs only the old size. A deleted store gets a temporary name.
- Between two moments, a step keeps the differences needed to reach the end farther from the present. Crossing a step exchanges its blocks with the live ones, preserving later moments as branches. Forgetting an intermediate moment can join neighboring steps.
- The kernel memory snapshot includes the page cache and pending writes. Taking a moment needs no disk flush. After `beginMoment` or `setBack`, disk and file workers leave kernel memory alone until released. Guest threads waiting on disk must settle before either worker stops.
- If a restore is interrupted, the next instance finishes `moments.plan` before opening the stores. The moments themselves expire when the runtime ends. Their memory copies are gone.
- If a write needs space for old blocks and less than 500 MB remains on [Cauldron's disk](machine.md#disk-usage-and-limits), or the blocks cannot fit, the worker discards history so the write can proceed.
- `readStores(moment)` streams the stores from that moment while programs continue. `writeStores` checks and imports the stream into a folder with no containers or volumes. See the [store tests](../machine/test/store-moments.test.ts).

Only `container-` stores and `volume-` stores for names without a leading dot participate. The `goesBack` rule excludes immutable images, cauldron-bridge settings and credentials, and Cauldron's own volumes such as `.host`. A restore must leave the bridge setting and any updated logins intact.

The worker flushes excluded volumes before restoring memory, invalidates their stale pages and reloads their indexes. Programs using those volumes wait. Open files continue if they still exist, otherwise access fails with `ESTALE`. `inotify` reports lost events.

## Setting back

1. The runtime pauses threads and asks the disk worker to restore the target stores. If the moment is unavailable, it can still release the threads without changing the files.
2. Workers leave Wasm. The runtime reloads process, kernel and shared memory. Failure after the stores have changed can leave the runtime unusable.
3. The kernel adjusts its clock offset and lists the saved threads. The runtime restores the state of each component, reopens the stores and installs the current disk budget before allowing the workers to call `resume`.

Later saved moments remain as another branch. Unsaved changes after the latest moment do not form a new branch automatically.

## What is lost

These limits apply when the runtime restores a moment.

- Connections to external services and from browsers to published ports reset. Connections between containers remain. Restoring memory cannot undo requests already sent.
- Random numbers can differ after restore. Copies of the same memory contain the same keys.
- Previously displayed output stays on screen. Consumers can use `Output.at` to detect a return to an earlier position.
- [Native Wasm programs end](../kernel/babayaga/src/attention.rs) as if by `SIGKILL` (exit status 137). The emulator can restore arm64 and x86-64 programs. [Suspend](#suspend-and-resume) refuses a checkpoint while native Wasm programs are running.

## Rules for every part

1. **Keep a held thread's state in memory.** An emulated thread rests only in `linux_1.check_in` or `linux_1.take_signal`. At either point `resume(cpu, stack)` in a new worker must continue exactly where the old worker stopped. Repeat a call that has yet to return a result.
2. **Clean up waiting calls.** The kernel wakes the call, which exits all queues and returns `-EINTR`. The emulator calls `take_signal` to hold the thread. With no signal to deliver, retry using the deadline and progress stored in [`Thread`](machine.md#thread-state-during-pauses). Delivering a signal to a handler clears both. A call trying to wait during a hold returns `-EINTR` immediately. Restore the previous mask before retrying `sigsuspend` or `ppoll` after a return without a signal.
3. **Use kernel clocks.** `CLOCK_MONOTONIC` and `CLOCK_BOOTTIME` use a host clock plus an offset in kernel memory. Adjust the offset on restore to continue both clocks from the pause. Keep no other host times in the kernel or emulator. `CLOCK_REALTIME` jumps to the current time.
4. **Reconstruct function tables.** The worker's table can be empty or belong to another program. Track its contents separately from process memory in JavaScript or Wasm globals.
5. **Save host state.** Kernel memory identifies processes, their threads and `cpu` addresses, containers and programs started by the engine. For other state such as names behind [placeholder addresses](networking.md#name-resolution), implement [`Part`](../machine/src/containers.ts). Return serializable data from `save()` and accept it in `restore(saved)`.
6. **Route writes through the disk worker.** It needs the old contents before each overwrite. Image stores are written once, remain immutable and stay outside moment history.
7. **Avoid pointers to JavaScript.** Numeric handles to host objects can expire. After restore, the kernel treats an invalid external connection as closed by its peer.

## Editor draft recovery

VS Code's Hot Exit records and Cauldron's checkpoint copies can hold different revisions of unsaved text. Keep the original records intact while identifying the right copy.

### Recover drafts from older containers

A plain container's workspace now follows its ID across renames. A project keeps its workspace across rebuilds. Older plain-container workspaces used names, and several containers could have used the same name. Their tabs, breakpoints and workspace-specific extension state stay in the old browser records. User settings and installed extensions remain available.

Open a plain container in the same browser profile and Cauldron installation. **Older container drafts available.** appears once per tab when a closed workspace has readable drafts. Choose **Download drafts**. To repeat a canceled download, open Cauldron in a fresh tab. Close any older editor for the original container first.

Extract `cauldron-drafts.tar` into a private folder. If a store was unavailable or an older record failed validation, `cauldron-drafts-partial.tar` contains only the readable drafts. In `index.json`, each numbered file has an old container name, a resource URI and a source. Hot Exit and checkpoint copies can differ. Compare the contents before copying text into the intended file. The archive can contain sensitive data. Downloading leaves both stores untouched.

Choose **Try Again** if the storage check failed. If every identified draft is unreadable, the editor reports **Older drafts unreadable.** The records remain available for inspection.

#### Inspect the original records

In the same Cauldron page or extension editor, use the browser console. These checks read the stores without changing them. For Hot Exit, look for the old name beneath `/User/Backups/container-`. A missing database means this profile has no native records there.

```js
const result = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})
const open = indexedDB.open('vscode-web-db')
open.onupgradeneeded = () => open.transaction.abort()
const db = await result(open)
const native = () => db.transaction('vscode-userdata-store', 'readonly').objectStore('vscode-userdata-store')
const keys = (await result(native().getAllKeys())).filter(key => String(key).startsWith('/User/Backups/container-'))
keys
```

Choose a key in place of `keys[0]`. The first line identifies the URI and editor. The remaining bytes hold the draft. For plain text use `new TextDecoder().decode(body)`.

```js
const raw = await result(native().get(keys[0]))
db.close()
const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw
const end = bytes.indexOf(10)
const body = end >= 0 ? bytes.slice(end + 1) : undefined
new TextDecoder().decode(bytes.slice(0, end))
```

For checkpoints, list the editor metadata in the active storage folder. Check the original `id`, `capturedAt` and any `.discard.json` records. Old versions can remain after a save, discard or subsequent edit. Read the selected payload with `await readDraft(records[0].backupKey + '.bin')`. For plain text call `.text()` on that file.

```js
const root = await navigator.storage.getDirectory()
const folder = await root.getDirectoryHandle('cauldron-editor-backups.cauldron')
const readDraft = async name => (await folder.getFileHandle(name)).getFile()
const names = await Array.fromAsync(folder.keys())
const records = []
for (const name of names.filter(name => name.endsWith('.meta.json'))) {
  try {
    const record = JSON.parse(await (await readDraft(name)).text())
    if (record.viewId.startsWith('workspace:container-')) records.push(record)
  } catch {
    console.warn('Unreadable metadata', name)
  }
}
records
```

### Retrieve editor drafts from a replaced disk

**Replace local data** keeps earlier editor checkpoint files in a separate `before-…` folder in this browser. Startup and Suspend skip those folders, and they stay out of portable backups.

In the console of the same Cauldron page or extension editor, list the folders and choose one by name.

```js
const root = await navigator.storage.getDirectory()
const drafts = await root.getDirectoryHandle('cauldron-editor-backups.cauldron')
const folders = (await Array.fromAsync(drafts.keys())).filter(name => name.startsWith('before-'))
folders
```

Replace `folders[0]` with the chosen entry. Read a `.meta.json` file to identify the original path, revision and capture time. The matching `.bin` holds the draft bytes. Use `file(name)` for a File or `text(name)` for plain text.

```js
const previous = await drafts.getDirectoryHandle(folders[0])
const file = async name => (await previous.getFileHandle(name)).getFile()
const text = async name => (await file(name)).text()
await Array.fromAsync(previous.keys())
```

Check any `.discard.json` files and `cleanup.json` before recovering text. The latter maps local Save and Discard requests to their original JSON strings. Pending recovery records name the workspace and backup keys. Copy the selected contents into a separate file and leave the recovery folder intact.
