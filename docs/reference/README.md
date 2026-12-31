# Technical reference

[Documentation](../README.md)

[How Cauldron works](../how-it-works/README.md) follows a request to start nginx from the editor to the server's listening socket. For tested images and practical boundaries, see [What works and current limits](../compatibility.md). For step-by-step instructions, see [Using Cauldron](../using/README.md). The [source guide](../development/components.md) maps each part to its implementation.

## Environment files and commands

- [`.cauldron` environment configuration](../cauldron-file.md) defines `dev`, `needs`, services and configuration precedence. The web app template combines [`.cauldron`](../../templates/web-app/.cauldron) and [`compose.yaml`](../../templates/web-app/compose.yaml). Check field names and types in the [Cauldron schema](../../core/crates/compose/schema/cauldron.json) and [Compose schema](../../core/crates/compose/schema/compose-spec.json).
- [Restarting an app from Preview](../using/networking.md#restart-an-app-from-preview) covers `dev.run`, VS Code tasks and the environment terminal.
- [Command line](../automation/cli.md) explains which engine and environment a command reaches. [Docker CLI compatibility](../../cli/README.md#docker-cli-compatibility) lists differences. Start [Compose](../using/compose.md) services with `cauldron compose up`.
- [Cauldron's terminal](../../cli/terminal/README.md) lists the bundled programs. See [Dev environment tools](../../cli/tools/README.md) for the contents of `/opt/cauldron`.

## Engine and container runtime

The [container engine](../how-it-works/engine.md), wci, handles requests from the editor and command line. Its [Docker API reference](../docker-api.md) covers [supported endpoints](../docker-api.md#endpoints), [container options](../docker-api.md#creating-a-container), [Cauldron API extensions](../docker-api.md#cauldron-api-extensions) and [errors](../docker-api.md#errors). The engine and CLI share [request and response types](../../core/crates/api/src/lib.rs).

### Runtime contracts

- The [runtime](../machine.md) connects the engine to Baba Yaga, the CPU emulator, workers and disk. [`RuntimeHost` and `ImageStoreHost`](../../machine/src/types.ts) specify the operations the engine can request.
- [Running Linux programs](../how-it-works/programs.md) explains instruction execution. The [CPU emulator contract](../machine.md#cpu-emulator) covers instruction support and translation.
- [Baba Yaga](../how-it-works/kernel.md), Cauldron's Linux compatibility layer, handles system calls. The [Linux call table](../linux-calls.md) lists support and differences from Docker. The [wosix reference](../../kernel/wosix/reference.md) gives signatures and errors for WebAssembly programs.
- The [file system contract](../file-systems.md) covers [mounts](../file-systems.md#mounts), layers and the [`FileSystem` interface](../../images/crates/file-system/src/lib.rs). See [write durability](../machine.md#file-storage-and-write-durability) for when changes reach browser storage.

## Networking

[How networking works](../how-it-works/network.md) explains when traffic stays inside Cauldron and when it goes through [cauldron-bridge](../networking.md#cauldron-bridge) on your computer. The [networking reference](../networking.md) covers [service names](../networking.md#name-resolution), [port mappings](../networking.md#ports) and [Scry, Cauldron's web proxy](../networking.md#scry).

[Ports and Preview](../using/networking.md) covers each installation. The [local server](../../server/README.md) provides Git and registry proxies that [static hosting](../../tools/pages/README.md#static-host-limits) lacks.

## Data access and recovery

- See [Logins and secrets](../logins.md) for environment access rules. Use [Settings](../using/settings.md) for variables and file mounts.
- [Files and running state](../how-it-works/files.md) explains what survives a restart. The [saving reference](../saving.md) covers [Suspend and Resume](../saving.md#suspend-and-resume) checkpoints and [backup and restore](../saving.md#backup-and-restore), including archive contents, exclusions and draft recovery. For the steps in the editor, see [Saving and recovery](../using/saving.md).
- [Runtime snapshots](../machine.md#saving-and-restoring-machine-state) let [compatibility tests](../../tests/README.md#rewind-during-execution) restore a running program and compare its output with Docker.

---

[Development](../development/README.md) | [Documentation](../README.md) | [Cauldron overview](../../README.md)
