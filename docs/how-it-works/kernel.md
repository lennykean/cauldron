# Baba Yaga

[Documentation](../README.md) / [How Cauldron works](README.md)

**Baba Yaga is Cauldron's kernel.** A kernel manages running programs, called *processes*, and controls their access to files, terminals and network connections. A program asks the kernel for a service, such as opening a file, through a *system call*.

A Linux container normally shares the kernel of the machine running Docker. That's why an image can supply programs and libraries without a kernel of its own. Chrome gives a web page memory and storage, but it doesn't offer Linux system calls. Cauldron runs Baba Yaga in the browser to answer those calls.

The [CPU emulator](programs.md) executes a Linux program's machine instructions. When the program makes a system call to open a file, the emulator passes the request to Baba Yaga. The kernel finds the file, checks the program's permissions and returns a result.

## Reading the saved file

Suppose your project uses a Debian-based image. You save `message.txt` in the editor with the word `Hello` followed by a single Unix newline. When you run `cat message.txt` from the project folder, the image's `cat` program asks to open the file.

The [container engine](engine.md) stores your project's files in a *volume*. It attaches that volume to a folder in the container. This *mount* tells Baba Yaga where to look for the saved file. For example, in the [`shop` project](README.md#running-node-sumjs), the project volume is mounted at `/workspaces/shop`.

Baba Yaga gives `cat` a *file descriptor*, a number that identifies the open file. Each read request includes that number, the address in memory where the bytes should go and the space available there.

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

The kernel keeps track of the position in the file. A read with room for all of `message.txt` returns `6` for the five letters and the newline. The next read returns `0` because it has reached the end of the file.

## Writing to the terminal

`cat` writes the bytes it read to its *standard output*, the destination the shell set up for it. Here that's the terminal, so Baba Yaga sends `Hello` and the newline there. When `cat` exits, the kernel reports its exit status to the shell and the prompt returns.

In `cat message.txt | wc -l`, the shell asks the kernel for a pipe. A pipe connects the output of one program to the input of another. Now `wc` reads the same bytes from the pipe, counts the newlines and prints `1` in the terminal.

## Sharing one kernel

All containers running under one Cauldron engine share Baba Yaga. Each container has its own process numbers and mounts. Two containers can each have a process numbered 1, and a path such as `/workspaces/shop` in one container can be absent in another.

Mounting the same volume in two containers lets programs in both work with the same files, subject to file permissions.

Programs can also communicate without sharing files. In the [Gitea example](../using/compose.md#run-gitea-with-postgresql), Gitea connects to a PostgreSQL database at `db:5432`. Cauldron's name service looks up `db` on their shared network. Gitea asks the kernel to connect to that address on port `5432`. [Gossamer](network.md#gossamer), Cauldron's virtual network, carries the data between the two programs in memory.

## wosix

Chrome can run programs built for WebAssembly (Wasm) directly. The bundled [`cauldron` command](../automation/cli.md) is one of them. It runs in a container and calls Baba Yaga through **wosix** (Wasm Operating System Interface). This interface provides POSIX calls, the standard operations Unix programs use to open files, write output and connect to other programs.

For example, `cauldron ps` asks the engine for the container list and writes it to the terminal through wosix. The Linux version of `cat` writes through the emulator. Both programs use Baba Yaga's terminal service.

## Compatibility

Baba Yaga implements a subset of Linux system calls. A program that requires a missing call can fail even if the emulator runs every instruction it uses. The [Linux call compatibility table](../linux-calls.md) lists these limits. For implementation details, see the [wosix call reference](../../kernel/wosix/reference.md), [kernel runtime contracts](../machine.md#baba-yaga-kernel) and [kernel implementation](../../kernel/README.md#kernel-implementation).

[Run a script in the editor](../using/editor.md#running-a-file) or continue to [Files and running state](files.md) to see what survives a container rebuild and how to [back up your work](../using/saving.md).
