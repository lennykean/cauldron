# File system interface

[Documentation](README.md) / [Technical reference](reference/README.md)

A single path in a container can cross several file systems. For example, the [editor walkthrough](using/editor.md#running-a-file) runs `node sum.js` in `shop-dev`. The executable comes from the image. The script at `/workspaces/shop/sum.js` lives on the environment's volume, so you can keep editing it after a rebuild.

Cauldron's Linux compatibility layer, [Baba Yaga](how-it-works/kernel.md) (called the kernel in internal code and paths below), resolves each path in the calling container. When it reaches the mount at `/workspaces/shop`, it switches from the root file system to the volume. Both implement the same [`FileSystem` interface](../images/crates/file-system/src/lib.rs).

For the effect of a rebuild on these files, see [Files and running state](how-it-works/files.md). The kernel contract covers [mounts](#mounts), [operations](#filesystem-operations), [guarantees](#file-system-guarantees) and [write durability](#page-cache-and-disk-worker).

## Container file systems

| Path | File system | Where the data lives |
|---|---|---|
| `/` | `StoredFiles` over the image's read-only `ImageFs` | Container changes and shared image layers in browser storage |
| A volume's mount point | `StoredFiles` with no underlying image | A separate volume in browser storage |
| `/dev/shm` and `tmpfs` mounts | In-memory files | Kernel memory until the container stops |
| `/dev` | Devices | Kernel |
| `/proc`, `/sys` | Process and system information | Kernel |
| `/etc/hosts`, `/etc/hostname`, `/etc/resolv.conf` | Files supplied by the engine at startup | Separate mounts in kernel memory |

The kernel prepares the [container root](../kernel/babayaga/src/storage.rs) with mount points, `/.dockerenv` and the `/etc/mtab` link to `/proc/mounts`. Unchanged entries from this step stay out of `docker diff` and new image layers. The engine's mounted files cover the paths beneath them.

### Root file system layers

The [image store](../images/README.md#unpack-and-merge-image-layers) merges the layer indexes into a single read-only tree. Containers share the original file data. Each records changes in its own writable layer.

- A write copies only the 4 KiB blocks it changes. Changing an owner, mode or timestamp alone leaves the data in the image.
- The creation time reported by `attributes` is 0 for an image file. Once the writable layer takes over the file, its creation time reflects that first change.
- Deleting an image file records a deletion in the writable layer. Other containers still see the file.

## Mounts

Each container has a [mount table](../kernel/babayaga/src/mounts.rs). A `Mount` exposes a whole file system (`Instance`), a subdirectory or one file. The [runtime](../machine/src/files.ts) applies mounts on each start, parents before children. An inner mount can therefore redirect `/workspaces/shop/node_modules` to a different volume from the rest of `shop`.

- **Shared volumes.** Mount the same `Instance` in every container using a volume. Its number is `st_dev`. The kernel uses this number and the node to identify `flock` and record locks across containers.
- **Path resolution.** A `Location` pairs a node with its mount. This lets `..` leave a mount and keeps the correct restrictions in effect. Read-only, `nosuid`, `nodev` and `noexec` apply per mount. A volume can be writable in one container and read-only in another. Calls to `mount` and `umount2` fail with `EPERM`.
- **Initial contents.** When copying is enabled, the runtime fills an [empty volume](../images/crates/wci-files/src/fill.rs) from the directory at the target before mounting it. An existing nonempty volume keeps its contents. Removing the container removes the mount. The volume has its own lifetime.

### Single-file mounts

A volume file mounted by name follows replacements. For example, `git config --global` can replace a writable `~/.gitconfig` with a new file. All containers using that name see the replacement. Removing the name makes the file disappear from all of them. A Docker bind to a specific inode can instead return `EBUSY` on replacement or keep showing the old file after an external rename.

`Part::Name` stores the source directory and one name. [`paths::walk`](../kernel/babayaga/src/paths.rs) resolves that pair without exposing the source directory. The mount disallows creating a directory or symlink at that name and following a symlink through it.

A [rename across the mount](../kernel/babayaga/src/names.rs) can involve two file systems even when both names appear in the same directory. The kernel copies an ordinary file up to 16 MiB, publishes the complete destination in one step, then removes the source. Larger files, other file types and cross-mount exchanges return `EXDEV`.

### Ownership on shared mounts

With `FAKE_OWNER` each caller sees its own user and group as the owner. Containers with different users can share environment files, and `ssh` sees a key as belonging to its user. Creation and `chown` still record actual ownership for exports and older versions. Missing parent directories inherit the owner of the directory containing them, so `node` can create other files beside `/home/node/.config/gh`.

**Owner-only permissions cannot separate users on this mount.** Any user who can reach the file gets the owner's permissions.

## File system calls in the kernel

File systems run in kernel memory on the thread that made the call. A single kernel serves all containers in an engine. Ordinary reads in another container using the same volume see completed writes through the same file system. [Shared memory mappings](machine.md#shared-memory) have separate visibility rules.

## `FileSystem` operations

A read-only implementation needs the first eight methods through `retain`. The trait supplies defaults for the rest. [`StoredFiles`](../images/crates/wci-files/src/stored.rs) overrides several defaults for writable layers and volumes. The table omits the receiver and the kernel-supplied `now` argument. See the [Rust definitions](../images/crates/file-system/src/lib.rs) for types and defaults.

| Operation | Purpose |
|---|---|
| `root()` | Return the top directory. The kernel keeps it in use permanently. |
| `lookup(dir, name)` | Find one entry, including `.` or `..`, and begin a use of the node. |
| `attributes(node)` | Return type, mode, owner, size, times and link count. |
| `read(node, position, buffer)` | Fill the buffer from the given position up to end of file. |
| `list(dir, after, each)` | List entries in byte order after the given name, even if it disappeared. The callback must not call the file system. |
| `read_link(node, to)` | Read a symlink target and return its length. |
| `release(node)` | End one use of a node. |
| `retain(node)` | Begin another use. Pair it with another `release`. |
| `is_from_image(node)` | Check whether the data still comes from an image. Shared mappings depend on this. |
| `origin(node)` | Return the layer digest and offset of unchanged image data to reuse [translated code](machine.md#reusing-translated-code). |
| `set_attributes(node, changes)` | Change mode, owner, size or times. |
| `write(node, position, data)` | Return the range written, including a partial write. An error means zero bytes written. |
| `replace(node, data)` | Replace contents in one step where supported. |
| `stage(owner)`, `replace_from(node, staged)` | Stream to a private file, then move its contents to the original in one step. For a new file, use `link` to give it a name. Release the staged file on completion or abort. |
| `create(dir, name, new, owner)` | Create a file, directory, symlink, socket, device or named pipe. |
| `link(node, dir, name)` | Add a hard link. |
| `remove(dir, name, is_directory)` | Remove an entry. A directory must be empty. |
| `rename(from_dir, from, to_dir, to)` | Move an entry and replace an existing target. |
| `rename_new(...)` | `StoredFiles` renames only if the target is absent, checking and moving in one step. The default checks separately, so another caller can create the target before the rename. |
| `exchange(...)` | Swap two entries atomically in `StoredFiles`. The default returns `EINVAL`. |
| `create_nameless(dir, owner, can_get_name)` | Create an unnamed file for `O_TMPFILE`. If allowed, `link` can give it a name. The container root file system lacks this operation. |
| `allocate(node, start, end, grows)` | Reserve space where supported. Browser storage can only extend the file if `grows` is set. |
| `punch(node, start, end)` | Make a hole without changing file size. |
| `find(node, position, what)` | Find the next data or hole. |
| `usage()` | Return capacity and free space. |
| `read_extended`, `list_extended`, `change_extended` | Manage extended attributes. The kernel checks access to each name. |
| `sync(node)` | `StoredFiles` waits for pending data and index writes to flush or report an error. The default returns success without flushing. |
| `watch(node, watch)`, `stop_watching(node, watch)` | Start or stop reporting changes to a file or directory. |
| `close()` | Release file system resources after the last use. |

Development servers can use [`inotify`](machine.md#file-events-with-inotify) to reload a page when a file changes. The kernel adds events such as opening a file, which leaves its contents unchanged.

## File system guarantees

- A 64-bit node number stays the same for the life of the file, including across restarts.
- Names are byte strings of at most 255 bytes.
- Errors use Linux error numbers.
- Sizes and positions are 64 bits. Times are signed 64-bit nanoseconds since 1970.
- The kernel walks paths, follows symlinks and checks permissions. A file system handles one name at a time.
- An operation may wait for disk access. It may hold only the file system's own locks while it waits.
- An unlinked file stays usable until the kernel releases it. A removed directory retains its ancestors so a program inside can still go up.
- Within a file system, `rename` replaces the target atomically. Other programs see the old entry or the new one.

## Page cache and disk worker

`StoredFiles` and `ImageFs` use stores with read, write, resize and flush operations. A page cache in kernel memory serves reads with one copy into the program's memory. Containers using the same image share its cached pages. On a miss, the caller waits for the disk worker to read the data.

[Image reads](../kernel/babayaga/src/storage.rs) start with 64 KiB of read-ahead and writable data with 32 KiB. The [cache](../images/crates/wci-disk/src/readers.rs) doubles the request for sequential reads up to 256 pages (1 MiB) or an eighth of the cache, whichever is smaller, with a minimum of one page.

A journal keeps the index consistent with the data after interruption. The kernel normally writes changes to the browser after about 50 ms and schedules a flush after 5 seconds for power loss. A successful `fsync` or editor save on a stored file waits for the flush.

Before reporting a program exit, the [runtime](../machine/src/containers.ts) waits up to two seconds for a write to browser storage. It still reports the exit if the write fails or times out. A power cut soon after the first visit can lose even flushed files. See [File storage and write durability](machine.md#file-storage-and-write-durability) for failure cases and [mount tests](../machine/test/mounts.test.ts) for examples of live changes.

## File state during a pause

Open files and pending writes are part of kernel memory. A runtime moment captures that memory and tracks subsequent disk changes. **Suspend** also flushes the stores and saves a checkpoint that can survive the end of the session. See [Saving and restoring state](saving.md) for what each can restore.

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
