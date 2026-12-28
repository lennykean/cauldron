# Running Linux programs in Chrome

[Documentation](../README.md) / [How Cauldron works](README.md)

A Linux executable contains machine instructions for a particular kind of processor, such as arm64 or x86-64. Chrome can run JavaScript and WebAssembly (Wasm) in a web page, but it has no way to start a Linux executable from a Docker image directly.

Cauldron's **CPU emulator** runs those instructions in the browser. A shell, a database server and a Python interpreter all use the same mechanism. When a program needs to open a file or write to a terminal, it makes a Linux *system call*. The emulator passes the request to [Baba Yaga](kernel.md), Cauldron's kernel.

## Starting a command

Suppose the [container engine](engine.md) has started a project container from a Debian-based image. In the project's terminal, you type `cat message.txt`. The shell finds the `cat` executable in the image and asks the kernel to start it with `message.txt` as an argument.

This starts a **process**, a running copy of the program. It inherits the shell's working folder and terminal. Cauldron assigns a browser worker to run the program's instructions. Workers run code separately from the editor, so you can keep editing while a command runs.

## Running the processor instructions

The emulator keeps track of the instruction to run next and the values the processor is working with. It can follow the instructions one at a time, a technique called *interpretation*. This lets the program start without converting the whole executable.

For **arm64**, the emulator also tracks which parts of the program run frequently. A loop that scans a large file for line breaks might run thousands of times. Translating the loop into Wasm lets Chrome run it again without interpreting each instruction. Translation takes time, so the emulator can leave rarely used code in the interpreter. The image stays unchanged.

For **x86-64**, the emulator currently uses the interpreter throughout. A program on either architecture can stop with an illegal instruction error if it requires an instruction the emulator doesn't support.

<a id="opening-the-script"></a>

## Opening a file

A program can compare characters in a filename using values already in memory. To open `message.txt`, `cat` needs the kernel's help. Baba Yaga looks up the name in the working folder, checks permissions and opens the file. The emulator resumes `cat` with the result.

The command reads the file and copies its contents to the terminal. If you saved the word `Hello` on a line by itself, that's what appears above the next prompt.

<a id="starting-node-in-the-project"></a>

## Running a script

In the [`shop` example](README.md#running-node-sumjs), the `shop-dev` container uses the `node:lts-slim` image. When you type `node sum.js` in `/workspaces/shop`, the shell starts the image's `node` executable. Node.js reads `sum.js` as a file, runs the JavaScript and prints `The sum is 6`.

Changing the project image can change which version of Node runs in the terminal. The [VS Code extension host](workspace.md#vs-code-extension-host) uses a separate Node.js runtime in a browser worker.

[Inspect a running container](../using/containers.md#inspect-or-change-a-container) or continue to [Baba Yaga](kernel.md) to follow the file read and the terminal output.

The [CPU emulator reference](../machine.md#cpu-emulator) covers instruction support and translation. The [emulator source guide](../../cpu/README.md) covers builds and tests.
