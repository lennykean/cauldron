# Baba Yaga

[Documentation](../README.md) / [How Cauldron works](README.md)

Baba Yaga is Cauldron's Linux compatibility layer. All containers in one engine share it: it translates Linux system calls from emulated programs onto the browser runtime and also serves Cauldron's own WebAssembly tools. (Internal code and technical references often call this layer the kernel.)

Most system calls run on the same browser worker as the program that made the call. A separate coordinator thread (the kernel thread) handles operations that need the browser, such as starting another worker or forwarding terminal output to the editor.

## Reading the saved file

Consider a development container with its environment volume mounted at `/workspaces/shop`. The editor has saved `message.txt` there with the word `Hello` and a newline. The environment shell runs `cat message.txt`.

The [CPU emulator](programs.md) passes the open request to Baba Yaga. Baba Yaga resolves the relative path using the process's working directory and the container's mounts. That takes it to the environment volume. After checking permissions, it returns a file descriptor to `cat`.

On a read, Baba Yaga first checks its file cache. If the bytes aren't there, the calling thread waits while Cauldron's disk worker fetches them from browser storage. Baba Yaga then copies the bytes into the program's memory.

```mermaid
---
title: Reading a saved file
---
sequenceDiagram
    participant P as Linux program
    participant E as CPU emulator
    participant K as Baba Yaga
    participant F as Saved file
    P->>E: Read request
    E->>K: Pass the request
    K->>F: Read at this position
    F-->>K: File bytes
    Note over P,K: Baba Yaga copies bytes into the program's memory
    K-->>E: Byte count
    E-->>P: Resume with count
```

The read returns six bytes. The program can now write them to its terminal.

## Writing to the terminal

Baba Yaga handles the write and the coordinator thread forwards the output to the terminal in the editor. The editor displays `Hello`.

In a pipeline such as `cat message.txt | wc -l`, the data between the two processes stays inside Baba Yaga. Only the final output, `1`, goes back to the editor.

## Sharing one compatibility layer

All containers running under one Cauldron engine share Baba Yaga. Each container has its own process numbers and mounts. Two containers can each have a process numbered 1, and a path such as `/workspaces/shop` in one container can be absent in another.

Mounting the same volume in two containers lets programs in both work with the same files, subject to file permissions.

Programs can also communicate without sharing files. In the [Gitea example](../using/compose.md#run-gitea-with-postgresql), Gitea connects to a PostgreSQL database at `db:5432`. Cauldron's name service looks up `db` on their shared network. Gitea asks Baba Yaga to connect to that address on port `5432`. [Gossamer](network.md#gossamer), Cauldron's virtual network, carries the data between the two programs in memory.

## wosix

The browser can run programs built for WebAssembly (Wasm) directly. The bundled [`cauldron` command](../automation/cli.md) is one of them. It runs in a container and calls Baba Yaga through wosix (Wasm Operating System Interface). This interface provides POSIX calls, the standard operations Unix programs use to open files, write output and connect to other programs.

For example, `cauldron ps` asks the engine for the container list and writes it to the terminal through wosix. The Linux version of `cat` writes through the emulator. Both programs use Baba Yaga's terminal service.

## Compatibility

Baba Yaga implements a subset of Linux system calls. A program that requires a missing call can fail even if the emulator runs every instruction it uses. The [Linux call compatibility table](../linux-calls.md) lists these limits. For implementation details, see the [wosix call reference](../../kernel/wosix/reference.md), [compatibility layer runtime contracts](../machine.md#baba-yaga-compatibility-layer) and [Baba Yaga implementation](../../kernel/README.md#kernel-implementation).

---

Run a [script in the editor](../using/editor.md#running-a-file) or continue to [Files and running state](files.md) to see what survives a container rebuild and when you need a [backup](../using/saving.md).
