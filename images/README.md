# Image layers and writable storage

Two containers started from `nginx:alpine` can serve different versions of `/usr/share/nginx/html/index.html`. They share the original file in a read-only image layer. Editing the file in one container records the change in that container's writable layer. Mount a volume at the directory and nginx reads the volume instead. See [Images and containers](../docs/how-it-works/engine.md) and [Files and running state](../docs/how-it-works/files.md).

The [image store](../machine/src/images.ts) fetches layers for the engine and calls the [Wasm module](crates/web/src/lib.rs) in this directory to unpack and merge them. [Baba Yaga](../docs/how-it-works/kernel.md) uses the resulting index and the file systems here to serve reads and writes. For registry access by installation, see [Image storage and registry access](../docs/machine.md#image-storage-and-registry-access).

## Storage implementation

### Unpack and merge image layers

1. [`Unpacker`](crates/wci-images/src/layer.rs) reads [plain, gzip or zstd layers](crates/wci-images/src/decompress.rs) as they arrive. It returns uncompressed tar data for the image store to write and indexes each entry’s attributes and location. It rejects bzip2 and xz.
2. `Merger` combines indexes in layer order. For example, a `.wh.index.html` entry hides `index.html` from lower layers. The image store checks the layer digests and publishes the image once all its layers are complete.
3. [`ImageFs`](crates/wci-files/src/image.rs) opens the merged index. A lookup identifies the layer and offset to read. The file data stays in the shared, uncompressed tar archive, so opening another container needs no second copy.

The [index builder](crates/wci-images/src/tree_builder.rs) rejects names longer than 255 bytes and limits the estimated memory for a layer or image file list to 1 GiB. A small archive can imply many parent directories.

### Writable layers and volumes

[`StoredFiles`](crates/wci-files/src/stored.rs) uses an `*.index` store for metadata and a journal, and `*.data` for file data. With `ImageFs` underneath, it holds one container's changes. A volume uses the same format without an underlying image. [`fill`](crates/wci-files/src/fill.rs) can initialize an empty volume from an image directory.

- **Copy on write.** Renaming an image file or changing its owner, mode or time leaves its data in the archive. A write copies the 4 KiB blocks it changes.
- **File identity.** File numbers stay stable, an open file survives unlinking until the last close, and `rename` is atomic. Hard links, symlinks, pipes, sockets, devices and extended attributes are supported.
- **Sparse files.** Holes take up no space, and `fallocate` can make new ones. A hole over data still supplied by the image needs blocks of zeros to hide it.
- **Crash recovery.** Each [journal record](crates/wci-files/src/journal.rs) includes the previous record's checksum in its own. Larger writes reach storage before the record that refers to them. Periodic snapshots replace long runs of records. Two headers alternate so the earlier snapshot remains available until the new one is complete.
- **Sharing.** Containers mounting the same volume share one `StoredFiles` in the kernel. The FUSE tests use [`wci_files::volume`](crates/wci-files/src/volume/mod.rs) to let clients send requests through shared memory to a worker that owns the files.

### Disk worker and page cache

`wci-disk` connects the file systems on the calling threads to the disk worker that opens the stores. One memory budget covers all cached stores. Sequential reads fetch progressively more pages in advance. Pages used only once are evicted first.

Writes can finish in memory. A journal record, a sync or a backlog of changes sends pages to the queue. The worker writes data before the records that reference it and processes flushes in order. A queued page is immutable, so a subsequent write gets a copy. See [write durability and failure cases](../docs/machine.md#file-storage-and-write-durability).

In-memory stores have no backing file. `wci_disk::threads` runs the cache and queue in an ordinary program for tests.

### Kernel file system interface

The kernel uses the [`FileSystem` trait](../docs/file-systems.md#filesystem-operations), types and error numbers in [`crates/file-system`](crates/file-system/src/lib.rs) directly. The crate requires neither the standard library nor an allocator.

- The kernel's buffers implement `Input` and `Output`. `place()` locates the next part of the buffer in Rust memory (`Here`) or in another memory (`Elsewhere { address, len }`). Storage with access to the caller's memory can copy directly.
- The default `watch` returns `EOPNOTSUPP` and `stop_watching` does nothing. Implementations send events to `file_system::report` in the kernel.

## Storage crates and tools

| Folder | Contents |
|---|---|
| `crates/file-system` | The `FileSystem` trait, its types and Linux error numbers |
| `crates/wci-files` | `ImageFs`, `StoredFiles` and shared volumes |
| `crates/wci-disk` | Page cache and disk worker request queue |
| `crates/wci-tar` | Reads and writes tar archives, piece by piece. The kernel uses it too, for `docker cp` and `docker commit` |
| `crates/wci-images` | `Unpacker` and `Merger`, the names of stores, and tests of everything together |
| `crates/web` | The image store's Wasm module, called directly by [JavaScript](../machine/src/images/tools.ts) |
| `crates/web-tests` | Browser tests for shared volumes |
| `crates/testing` | Reference file system, random operations and crash checks |
| `crates/native-host` | Stores in an ordinary folder |
| `crates/command` | `dist/wci-images` |
| `crates/fuse` | Mounts image and volume files in Linux |
| `scripts` | Build and checks |
| `test` | Docker comparisons and browser tests |

## Build and test the image store

Follow the [development setup](../docs/development/README.md) and run these commands in `images/` with Node.js 25 or later. The [build script](scripts/build.ts) writes to `dist/`. Use `npm run build -- wasm` to build only the image store module.

```sh
npm ci
npm run build
npm run unit
```

`npm test` runs the checks below in order. The browser tests launch a separate headless Chrome. The [Docker comparisons](test/lib/docker.ts) use the `colima-cauldron` context. The [image tests](test/lib/images.ts) use `CAULDRON_MIRROR` for Docker Hub, defaulting to `127.0.0.1:5001`. See [build and test tools](../tools/README.md) for setup.

| Command | Coverage |
|---|---|
| `npm run check` | TypeScript, Rust formatting and Clippy |
| `npm run unit` | Rust workspace tests excluding FUSE |
| `npm run compare` | [Image files compared with Docker exports](#file-comparisons-with-docker) |
| `npm run browser` | Compare Chrome and Node.js image stores |
| `npm run push` | Exchange images with Docker through a test registry, including pushes from Chrome |
| `npm run volume` | Share a volume between Chrome workers |
| `npm run crash` | Check recovery after interrupting writes in native processes and Chrome |

The [additional scripts](package.json) run separately. `npm run client` exercises the Docker CLI against both engines and requires the Cauldron engine, kernel and emulator. `npm run linux` runs pjdfstest and fsx on FUSE mounts. `npm run sabotage` introduces faults in a copy of the code to check that tests detect them. `npm run bench` measures small files and volumes. `npm run speed` compares first pulls with Docker.

## File comparisons with Docker

[`npm run compare`](test/compare.ts) pulls the same image digest and platform in Cauldron and Docker. It compares the merged image tree with `docker export` from a container created without starting it. It checks file contents, type, permissions, ownership, size, timestamps, links and extended attributes.

To compare Alpine and list the expected differences, run this command in `images/`. Use `own` in place of `alpine` for the [local compression tests](test/lib/odd.ts) and [handmade layers](test/lib/handmade.ts).

```sh
npm run compare -- alpine --explain
```

Look for `same` beside each image. The [comparison rules](test/lib/compare.ts) account for files Docker adds or replaces, including `/etc/hosts` and `/dev/console`, and changes to parent directories and timestamps. Unexplained differences produce `DIFFERENT` and a failing exit status.

The test keeps pulled images in `cache/images/`. To inspect one, set `IMAGE_ID` to the 64 hexadecimal digits from its `image-<id>.index` filename. The [image command](crates/command/src/main.rs) accepts the ID with or without `sha256:`.

```sh
dist/wci-images list cache/images "$IMAGE_ID" /etc
dist/wci-images read cache/images "$IMAGE_ID" /etc/os-release
```

Use `describe` for one JSON record per file or `measure` for read timings. See the [disk store layout](../docs/machine.md#disk-store-layout) for the index and layer filenames.
