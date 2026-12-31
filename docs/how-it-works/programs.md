# Running Linux programs in the browser

[Documentation](../README.md) / [How Cauldron works](README.md)

Cauldron runs the Linux binaries already in a Docker image. It doesn't need the source code or a WebAssembly build of the application. Instead, it runs a CPU emulator in browser workers.

For images that offer both architectures, Cauldron prefers arm64 over x86-64. Both can run regardless of which processor your computer uses. The difference is how much work the emulator can hand off to the browser.

## Starting a command

Consider a shell running `cat message.txt` in a Debian container. The shell finds Debian's `cat` in the container. When it starts the program, Cauldron's [runtime](../machine.md#runtime-components) assigns a worker to the new thread.

On that worker, the emulator's Linux loader maps the executable and its interpreter, if present, into the process's memory. It sets up the initial stack so the program can read its arguments and environment.

## Running the processor instructions

The emulator can begin interpreting instructions as soon as the loader finishes. It doesn't have to translate the whole executable before the first instruction runs.

For arm64, the emulator also tracks which parts of the program run frequently. A loop that scans a large file for line breaks might run thousands of times. Translating the loop into WebAssembly (Wasm) lets the browser run it again without interpreting each instruction. Translation takes time, so the emulator can leave rarely used code in the interpreter. The image stays unchanged.

For x86-64, the emulator currently uses the interpreter throughout. A program on either architecture can stop with an illegal instruction error if it requires an instruction the emulator doesn't support.

## Opening a file

When `cat` makes a system call, the emulator hands control to Cauldron's Linux compatibility layer, [Baba Yaga](kernel.md). Most calls run right there on the same worker. Baba Yaga resolves `message.txt` against the container's mounts and returns the result to the emulator, which resumes the program.

If the emulator encounters an unsupported instruction, the program can fail before it ever makes a system call. Conversely, a binary can use supported instructions throughout and still fail because it needs a [Linux call](../linux-calls.md) Baba Yaga doesn't implement.

## Running a script

In the [Node.js tutorial](../using/editor.md#running-a-file), the command `node sum.js` starts the Linux executable `node`. It reads `sum.js` and runs the JavaScript in that file.

Changing the development image can change which version of Node runs in the terminal. The [VS Code extension host](workspace.md#vs-code-extension-host) uses a separate Node.js runtime in a browser worker.

---

Inspect a [running container](../using/containers.md#inspect-or-change-a-container) or continue to [Baba Yaga](kernel.md) to follow the file read and the terminal output.

The [CPU emulator reference](../machine.md#cpu-emulator) covers instruction support and translation. The [emulator source guide](../../cpu/README.md) covers builds and tests.
