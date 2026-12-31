# Container runtime architecture

[Documentation](README.md) / [Technical reference](reference/README.md)

The runtime is the part of Cauldron that runs programs in your browser and connects them to their files, network and terminal.

Suppose you have a development container called `shop-dev` with Node.js installed and a script called `sum.js` in its working directory. Here's what happens when you ask Cauldron to run `docker exec shop-dev node sum.js`.

1. The [container engine](how-it-works/engine.md), called wci, checks that you can use `shop-dev` and asks the runtime to start `node` there.
2. The runtime assigns the work to a browser worker so the editor stays responsive. The [CPU emulator](#cpu-emulator) on that worker executes the Linux binary.
3. When the program opens `sum.js` or writes its answer, Cauldron's [Linux compatibility layer](#baba-yaga-compatibility-layer), Baba Yaga, handles the system call. The runtime brings the output back to the terminal through the engine.

[How Cauldron works](how-it-works/README.md) follows a web server from the editor to its first request. This reference describes the interfaces and resource limits behind those steps.

- [Runtime components](#runtime-components) and [engine interfaces](#engine-interfaces)
- [CPU emulator](#cpu-emulator) and [Linux system calls](#linux-system-calls)
- [Baba Yaga compatibility layer](#baba-yaga-compatibility-layer), [workers](#worker-and-memory-pools) and [isolation](#memory-isolation-limits)
- [Disk and write durability](#file-storage-and-write-durability), [disk limits](#disk-usage-and-limits) and [image storage](#image-storage-and-registry-access)
- [Gossamer virtual network](#gossamer-virtual-network) and [live statistics](#live-process-and-network-statistics)
- [Kernel host calls](#kernel-host-interface) and [saving and restoring state](#saving-and-restoring-machine-state)
- [WebAssembly memory limits](#webassembly-memory-limits), [process layout](#process-memory-layout), [far addresses](#far-addresses) and [shared memory layout](#shared-memory-layout-per-container)

## Runtime components

To start a container, wci passes its configuration to `RuntimeHost.start`. The runtime sets up the mounts and network before starting the main program. To run another program in an existing container, a client sends wci the [Docker exec requests](docker-api.md#running-a-command-in-a-container) to create and start a process. wci checks access and uses the container's working directory unless the client overrides it. It passes the command and options to `RuntimeHost.exec`. The new process uses the existing mounts and network.

Both paths use the same steps to launch a Linux binary.

1. **Find the executable.** Baba Yaga looks up the program inside the container. For a name without a slash, it searches the program's `PATH`.
2. **Load the binary.** The runtime assigns a worker to the new thread. On that worker the emulator's [Linux loader](../cpu/crates/linux/src/loader.rs) maps the executable and its program interpreter, if present, into process memory and prepares the initial stack.
3. **Execute the instructions.** The [emulator](how-it-works/programs.md) interprets x86-64 and arm64 instructions. It translates frequently used arm64 code to WebAssembly (Wasm). Tools already built for Wasm, such as `cauldron`, run directly on a worker under Baba Yaga through [wosix](how-it-works/kernel.md#wosix).

Ordinary system calls run Baba Yaga (called the kernel in internal code and paths) on the same worker as the calling program. The separate kernel thread handles work that needs the browser, such as assigning a worker to a new thread and forwarding terminal input and output.

```mermaid
---
title: Runtime components in the browser
---
flowchart TD
    editor["Editor"] -->|Docker API| engine["wci engine worker"]
    engine -->|ImageStoreHost| images["Image store"]
    engine -->|RuntimeHost| runtime["TypeScript runtime"]
    runtime -->|Starts threads| workers["Program workers"]
    runtime -->|File API and archives| files["Files worker"]
    workers -->|Linux or wosix calls| kernel["Baba Yaga"]
    files --> kernel
    kernel -->|File data| disk["Disk worker"]
    kernel -->|Sockets| net["Gossamer virtual network"]
```

To follow a single command through these components, use the script from the [editor guide](using/editor.md#running-a-file). Leave the `shop-dev` development container running. From the [bundled terminal](quick-start.md#open-a-terminal), run `docker exec shop-dev node sum.js`.

The original script prints `The sum is 6`. If you saved the change from the [debugger example](using/editor.md#inspecting-a-variable), it prints `The sum is 7`. In both cases, Node.js exits and the main process in `shop-dev` keeps running.

The command reads two files from different places. The Linux executable `node` comes from the image. The script lives on the environment's volume at `/workspaces/shop/sum.js`. The kernel checks its cache for the script. If the bytes are missing, the thread waits while the disk worker reads them from browser storage. The runtime sends the output to wci, which streams it to the client. The client then reads the exit status.

For tests outside the browser, the [diagnostic CLI](../machine/README.md#build-and-run-the-cli) uses Node.js on your computer to host the runtime. For example, after building the runtime dependencies and preparing the Alpine image, `node machine/cli.ts run alpine echo hi` from the repository root runs Alpine's `echo` inside the container and prints `hi`.

### Engine interfaces

The [host interfaces](../machine/src/types.ts) let wci manage image contents separately from running processes.

- `ImageStoreHost` pulls and stores images. `RuntimeHost` creates and starts containers, attaches volumes and runs additional programs. The [engine](../core/README.md#host-traits) returns status 501 and the missing method's name for requests that require an unimplemented optional method (marked `?`).
- The engine, runtime and image store can share one thread or use three. [`remote.ts`](../core/web/remote.ts) carries calls, results, errors and streams over a `MessagePort` when the objects live on different threads.
- `docker build` and `docker commit` read a container's writable layer from the runtime as a tar archive and pass it to the store. The layer digest identifies the archive, so the store must return the same bytes.

## CPU emulator

The [CPU emulator](../cpu/README.md) runs the executable from the image. Its Linux loader maps the program into the process's memory and prepares the registers for the first instruction. The interpreter handles [arm64](#arm64-instruction-support) and [x86-64](#x86-64-instruction-support). The [runtime](../machine/src/kernel-thread.ts) lists `linux/arm64` first when selecting a platform. The translation and caching contracts below apply to arm64.

The worker runs `emulator.wasm` or one of [three other builds](#process-memory-layout) linked for different memory layouts. The `cpu/` Cargo workspace uses `no_std` with `alloc`. Native builds support instruction tests.

| Crate | Contents |
|---|---|
| `guest` | Guest memory access, the part of the CPU state that all architectures share, exits |
| `wasm` | Writes wasm modules |
| `translate` | Finds hot code, forms regions, structures control flow, batches modules. Works for any architecture |
| `arm64`, `x64` | CPU state and interpreters, with translation rules for arm64 |
| `linux` | Program loader, memory map, signal frames, threads, `fork`, `exec` |
| `emulator` | The wasm module: ties everything together and talks to the worker |

### Guest memory access

The guest is the Linux program running under the emulator. It sees one address space, but part of that space can refer to bytes shared with other processes. The emulator has to choose the right memory for each access.

Only the `guest` crate accesses those bytes. Its functions direct addresses in the [shared window](#memory-behind-the-shared-window) to a separate memory. In native tests they add the base address of a reserved 4 GB block.

### Interpretation and translation to wasm

A loop that runs thousands of times is worth translating to WebAssembly. Code that runs once is cheaper to interpret. For arm64 programs, the emulator makes that choice while the program runs.

1. The interpreter executes instructions and counts visits to each target. Its counter table (`heat.rs`) starts at 64 KB per thread and grows to 1 MB if needed.
2. The translator takes over after 300 visits to a target. It groups nearby code into a *region* and translates it to Wasm. The translated code keeps guest registers in Wasm locals and reads guest memory directly.
3. The dispatcher in Rust switches between interpreted and translated code and handles exits.

**How a translated region runs.** The dispatcher can call each region like a function. It supplies the CPU state, the next instruction address and the remaining stack space. Every region has the same Wasm signature.

```wat
(func (param $cpu i32) (param $pc i32) (param $room i32) (result i64))
```

The result tells the dispatcher where execution should continue. The low half holds the next address. The high half gives the reason the region returned, listed below. While a region runs, `cpu.pc` can still hold the entry address. The dispatcher updates it on return.

**Entering a region**

1. Check that `$pc` matches the expected entry address. A mismatch or an empty table slot returns `MISSING` with `$pc`. An *open region* accepts several entry addresses.
2. Check the interrupt flag and remaining browser stack (`$room` in bytes). A pending check-in or insufficient space returns `LOOKUP` and the region's own address to the dispatcher.
3. Load each register into a Wasm local on first use, or before a loop that needs it. Write changed registers back before calling another region or returning. Rare exits share the code that saves registers.

**Choosing which instructions to translate**

The dispatcher records the targets a program reaches. A branch to an unseen target leaves the region. If that path becomes common, the translator can give it a region of its own.

An ordinary region follows branches for up to 400 instructions. If a target already has a region on this thread, the translator normally jumps there to avoid duplicating code. The counter table in `heat.rs` can forget an existing region. That costs extra translation work but gives the same result. Small functions can be inlined, and open regions can keep an interpreter's dispatch loop together.

Loops become Wasm loops. After about a million instructions, typically less than a millisecond, control returns to the dispatcher to check for interruptions and pick up optimized code from the browser. If nested loops share a region's entry point, the translator gives the innermost loop a separate beginning.

**Following calls and branches**

- **Jump to another region.** The generated code uses `return_call_indirect` with table slot `SLOT_BASE + ((pc >> 2) & 0xFFFF)`.
- **Function calls (`bl`, `blr`).** A call uses the same table and predicts that `ret` will return the next instruction's address from the link register. If it does, the caller reloads the registers it needs and continues, even inside a loop. Otherwise the region passes the address back through the callers to the dispatcher. The caller saved the registers before the call, so a check-in, system call or `longjmp` can unwind the stack safely. Inlined functions follow the same rule.
- **Indirect branches (`br`).** Python's interpreter, for example, jumps from the handler for one instruction to the next. The interpreter and translated code record the most recent jump in `Control::jump`. The dispatcher remembers the destinations. On the next translation, a switch directs known targets to their blocks. Unknown targets leave the region. Branches with a common target can share a switch.
- **Distant targets.** Targets over 16 KB away, and targets of `br x16` or `br x17`, get separate regions. Linkers often use those registers for calls between a program and its libraries.
- **Open regions.** A switch with more than 24 targets requires an open region. It can contain up to 5,000 instructions. Each target's slot points to the same region, which begins with a switch. The translator rebuilds it when new targets reach a quarter of the previous target count.

The interpreter handles any instruction the translator hasn't implemented, one instruction at a time. The translator can also run offline. Given instruction bytes, an address and a list of entry points, `translate::Translator` returns a module. Without a running program, it can include paths that have no recorded visits.

**Reporting a fault at the right instruction**

In the interpreter, a failed memory access traps before it changes the registers. The `trapped` handler can reread the instruction to locate the address. A translated region may still hold updated registers in Wasm locals. After a trap, the saved registers can be out of date and `cpu.pc` can point to the region's entry with `Control::IN_REGION` set.

To get precise state for common faults, the translator checks for addresses below 64 KB or above 4 GB. On a failed check it saves registers, records the entry in `cpu.exit_info` and returns `INTERPRET`. The interpreter can then execute the instruction with accurate state.

- **Batching checks.** The region can group checks for several loads before the next store, call or other irreversible effect. It can safely repeat those loads in the interpreter. Loads below 64 KB see zeros. A load beyond the end of memory can still trap before the check, leaving imprecise state.
- **Loop checks.** A register that a loop only reads or increments needs a single check before the loop. That check can trigger an unnecessary fallback if the loop never uses the pointer, either operand in `[x0, x1]` could hold the address, or the pointer carries a tag in its top byte. After repeated false alarms, the dispatcher requests a translation that relaxes the check for those registers.
- **Limits.** State may still be imprecise for invalid stack or thread pointers (`tpidr_el0`), bad indexes with valid bases, a pointer incremented past the end of memory, a shared address without backing memory or an access up to 4 KB below or 64 KB above a checked register.

**Emulator failures.** A trap inside `trapped` itself or while holding an emulator lock can leave shared data partially updated. To avoid blocking other threads indefinitely, `runEmulated` in `machine/src/program-worker.ts` ends the process as if it received SIGKILL, identifies the emulator failure in the container log and discards the memory. `cpu/crates/linux/src/lock.rs` counts locks in a per-thread Wasm global. An emulator fault outside a lock can still look like a fault in the program.

**Condition flags.** `Control` records the instruction and operands that determine the flags (`flags`, `flags_a` and `flags_b`). The dispatcher computes the flags before exposing CPU state. If an immutable jump target replaces the flags before reading them, the region can skip saving them. The previous flags then remain in CPU state.

When a translated region stops executing, its exit code tells the dispatcher where to continue or which event to handle.

| Value | Name | Meaning |
|---|---|---|
| 0 | `LOOKUP` | Continue execution at the supplied address. |
| 1 | `CALL` | Handle a system call. The address points just past the instruction. |
| 2 | `INTERRUPT` | The check-in flag is set. Only the dispatcher returns this code. |
| 3 | `BREAK` | The instruction at this address is a breakpoint. |
| 4 | `UNDEFINED` | The instruction is invalid. On arm64 this also covers an address that isn't a multiple of four. |
| 5 | `CODE_CHANGED` | The program changed code (`ic ivau`). The dispatcher calls `changed` for the address in `cpu.exit_info` and resumes execution internally. |
| 6 | `FAULT` | On x86-64, the instruction at `cpu.pc` raised a fault such as division by zero. The lower half of `cpu.exit_info` holds the signal and the upper half holds its code. For `int3` breakpoints, `cpu.pc` points just past the instruction, as on Linux. |
| 7 | `MISSING` | The translation is missing or stale. No instructions ran. The dispatcher handles this internally. |
| 8 | `UNUSUAL` | The region's floating-point assumptions don't hold. No instructions ran. The dispatcher switches to the interpreter until the next jump. |
| 9 | `UNWIND` | Continue at the supplied address after unwinding all active regions. An instruction may have changed the processor mode or code in use. |
| 10 | `INTERPRET` | The instruction at this address is likely to trap. The dispatcher sends it to the interpreter. |

The floating-point check behind `UNUSUAL` avoids testing the rounding mode and inexact flag on every instruction. A translated region that uses floating point checks once on entry. It requires the default rounding mode and an already set inexact flag.

When `msr fpcr` or `msr fpsr` changes those conditions, the emulator unwinds all active regions. If exact results keep the flag clear for 1,000 attempts, the emulator sets it.

### arm64 instruction support

- The emulator supports ARMv8.0 and a few later features, including atomic instructions (LSE), `ldapr`, CRC32, and the instructions for flags, rounding products and dot products. `HWCAP` in `cpu/crates/arm64/src/interpret/system.rs` is the list for programs. Everything newer is undefined, so that a program never uses something that does not work.
- When an instruction traps, `cpu.pc` is its address, and the general registers are as before it. A handler can repair a register and have the instruction run again. `Architecture::fault_address` finds the address for the signal. If the instruction loads several vector registers, some can be loaded already. That is the same on a real CPU.
- Exclusive loads and stores (`ldxr`, `stxr`) are a compare-and-swap against the value that was loaded. So a store also succeeds if somebody has changed the value and changed it back in between.
- Atomic access to 128 bits (`casp`, `ldxp` and `stxp` with two 64-bit registers) takes one of 64 locks, because wasm has nothing for that. These instructions are atomic among each other. A store of another kind to the same 16 bytes at the same moment can get lost, and an ordinary load can see half of a change. In memory that several processes share, they are not atomic between processes. The child of a `fork` has to call `release_locks`, because a thread that does not exist there may have had one.
- An atomic access that is not aligned gives SIGBUS. Newer CPUs allow it within 16 bytes, an ARMv8.0 does not.
- Changed code: only `ic ivau` exits with `CODE_CHANGED`. The 64 bytes around the address can be different. `dc cvau` does nothing, and `CTR_EL0` says that it is not necessary.
- The clock (`cntvct_el0`) counts nanoseconds, with the function that `arm64::set_clock` was given. Without one, it is always 0.
- Pointer authentication, BTI and unknown hints do nothing. `TPIDRRO_EL0` is 0. The registers that describe the CPU can be read, as Linux allows it.

### x86-64 instruction support

- The emulator supports everything up to SSE4.2, `popcnt` and `cmpxchg16b` (x86-64-v2), and `cpuid` says exactly that. AVX, BMI, AES and `rdrand` are undefined. Programs that ask first find another way. Those that are compiled for a newer CPU end with SIGILL.
- Intel's manual decides what is right, because there is no x86-64 CPU here to compare with. The [x64-check instruction tests](../cpu/crates/x64-check/README.md) compare results with QEMU and the FEX-Emu tests and list the cases in which QEMU is wrong.
- The order of memory accesses: x86-64 programs expect other threads to see their writes in the order of the program. An ARM PC does not do that by itself. So as soon as a process has a second thread or shares memory, its accesses are atomic ones, or have a fence next to them. A process with one thread does not pay for it, and neither does an x86-64 PC. `cpu/crates/x64/src/interpret/memory.rs` has the reasons.
- When an instruction traps, `cpu.pc` is its address, and nothing has changed yet. An instruction with `rep` has done some of its steps, and the registers say how many are left. That is the same on a real CPU.
- `cmpxchg16b`, and `lock` with an address that is not aligned, take one of 64 locks, with the same limits as `casp` on arm64: they are atomic among each other, but not with ordinary accesses, and not between processes.
- Precision: SSE rounds as `mxcsr` says, and sets the bits for its errors. The x87 unit calculates with 80 bits, in software.
- The clock (`rdtsc`) counts nanoseconds, with the function that `x64::set_clock` was given.
- There are no 32-bit programs: `int 0x80` and far jumps are undefined.

### Self-modifying x86-64 code

An x86-64 program can overwrite its own instructions and immediately execute the replacement. Running a cached copy could execute the old instructions. When the emulator first reaches an address, it asks `guest::code::find(pc)` for the mapping's permissions. The Linux loader registers the lookup function at startup.

- Read-only executable code can stay decoded until `code_epoch` changes.
- Writable executable code needs a check on every execution. The emulator compares the current bytes with a saved copy.
- Unmapped or non-executable memory produces `FAULT` with `SIGSEGV`.

### Code change notifications

When a JavaScript compiler replaces machine code, several threads may still have translations of the old instructions. Each thread has its own function table. Cauldron needs a way to invalidate a translation on every thread without editing all those tables.

The emulator learns about changes from `ic ivau` on arm64 and from `munmap`, `mmap` and `mprotect` on both architectures. What happens next depends on where the code came from.

- Code generated in memory has key 0. For each translated region, `watch` creates a flag in process memory. Before running, the region checks the flag and returns `MISSING` if it's zero.
- **Invalidating a region.** `guest::changes::changed(start, length)` clears the flags of regions whose instructions overlap the changed bytes. A region can follow jumps into several address ranges. The emulator indexes those ranges by address because a compiler can call `changed` for every 64 bytes and .NET can have 100,000 regions.
- **Code already running.** If `changed` finds a match, the current thread returns `UNWIND` through its callers to the dispatcher. Another thread can continue executing the old translation until it returns, makes a Linux call or reaches a loop check. On an arm64 CPU the corresponding boundary is the next `isb`.
- Code mapped from a file uses a version counter instead. A mapping change increments `code_epoch` and JavaScript removes the old translations.

### Reusing translated code

Starting the same executable twice needn't mean translating it twice. A second process can reuse a translation if the file contents, offset and mapped address match. The emulator identifies the contents with four numbers.

- For an unchanged image file, the first three numbers come from the first three quarters of the layer digest. The fourth is the data offset in that layer. The emulator sets the high bit of the first number. Images sharing that layer get the same identity, even across visits.
- For other files the four numbers are the device, node, last change time and size. The high bit of the first number is clear.
- Each worker has a function table of its own. JavaScript (`machine/src/jit.ts`) remembers what is in it, also when the program has ended and its memory was cleared. So a worker keeps what is still right for its next program.
- `SLOT_BASE` is 8192. The emulator's own functions are below it. JavaScript makes the table larger and puts the stub in all slots.
- The first section of a translated module is a custom section with the name `regions`. After the name, it holds the address of each region in the module, as 32-bit numbers. This tells JavaScript which slots the module fills.
- The emulator calls `jit.map(start, length, key, …)` for each mapping with code. `key` is a hash of everything that a translation depends on: the identity of the file, the offset, the addresses where the mapping begins and ends, and what the process's addresses can mean: whether it uses shared memory, or has high or far addresses (`guest::memory_mode`). The end counts too, because a region can go on far behind its first address. If a program changes one page in the middle, what is in front of it and behind it gets other keys. JavaScript empties the slots of regions in this range that came with a different key. With the same key as before, they stay.
- All regions in a module belong to the same key. JavaScript keeps the modules by key in a library (`machine/src/code.ts`), which is in shared memory, together with an index of their regions. What one thread has translated, all others can use at once, in this program and the next ones.
- A module only gets into a worker's table when the program there looks for one of its regions. Each thread has a worker, and most threads do little but wait. A module takes 5 to 10 KB in every table that has it, so a program like Vite would need hundreds of MB for tables that nobody uses.
- Each container has a library of its own, because a hostile program can put any code into it, under any key. What all containers share comes from a translator outside of all programs, see below.
- The kernel thread keeps the library's modules while the container runs (`modules` in [pool.ts](../machine/src/pool.ts)). V8 can reuse compiled code across short-lived processes in the same container as long as a reference to the module remains.
- `jit.find(address)` looks for a region that begins at this address. If it is in the library, JavaScript puts its module in the table and returns 1. The emulator asks when an address is reached for the second time, and again before it translates it. So a program begins with everything that was translated for it before, in any worker. An answer of 0 takes a few tenths of a microsecond, a module from the library 5 to 10. It is also the way to get a region back that has lost its slot to another one. If the right region is in the slot already, the answer is 0: the emulator has tried it, so the code must have changed.
- The key is 0 for code that is not from a file, or no longer the same as in the file. Such regions are forgotten when the program ends, and until then the program says itself when it changes code.
- When a mapping changes, the process's `code_epoch` goes up. A thread compares it after each call and at each check-in, and then calls `jit.map` for all mappings with code. New threads, and the child after a `fork`, do the same before they run anything.

### Sharing translations across containers

Every `cauldron run` starts a container with an empty translation table. Translating the same 2,300 regions on every Python launch would add about a second each time. For code that still matches the image file, Cauldron can compile a module once and share it across containers.

1. The program's worker tracks addresses that `jit.find` can't resolve. It marks an address warm when execution reaches it twice and hot when it's ready for translation. The worker sends both lists to the kernel thread shortly after startup, every second while translation requests continue and just before exit.
2. When the requests stop or the program exits, the kernel thread (`machine/src/translations.ts`) reads the code in 1 MB chunks. It reopens the file for each chunk, checks that the file still matches and closes it so an open handle won't prevent container removal. If removal starts, it reads the remaining chunks immediately.
3. A separate worker (`machine/src/translator.ts`) combines regions for hot addresses into one module. It skips addresses already covered by another region. A region can include warm code but excludes code that no program reached. Including all code would quadruple the module size.
4. To trigger browser compilation without running guest code, the worker calls each region with an address that makes it return immediately. All workers can then use the compiled code.
5. The next startup message gives the program's worker any modules it's missing. The first time `jit.find` needs a region in a module, it installs all the module's regions in the table.
6. If an address inside an existing region becomes hot again, programs are jumping directly to it. The next module gives it its own entry point.

The address lists are hints. An incorrect hint wastes translation time, but execution at that address still has to match the interpreter. Cauldron limits the cost in two ways.

- **Translation time.** Each container gets an initial 30 seconds of work and then 20 ms per second. If the translator fails, Cauldron stops accepting requests from that container.
- **Memory.** Including V8's machine code, a module takes about 6.5 times its size. Under memory pressure, Cauldron evicts the least recently used modules from the largest consumer. When making room for that container's own code, it protects modules used in the last minute. This keeps a large build from repeatedly evicting and recompiling the same code.

The translator is `cpu/dist/translator.wasm`, from `cpu/crates/translator`:

| Export | Purpose |
|---|---|
| `reserve_code(length) -> address` | Room for the code |
| `reserve_targets(count) -> address` | Room for the addresses that should get regions, as 32-bit numbers |
| `reserve_seen(count) -> address` | Room for all addresses that programs have reached |
| `translate(machine, start, always, memory_mode) -> address` | Translates what is there. `start` is where the program has the code. The first `always` targets get a region of their own, the others only if no other region has them. Returns the address of four numbers: where the module is and its length, where the addresses of its regions are and how many. Returns 0 if it does not know the processor |

If two regions of a module have the same slot, it goes to the first one, and the module exports the other one under its address, as in `4005a0`. JavaScript keeps it for `jit.find`.

### Memory cost of translated code

The browser can use much more memory than a container reports because V8 allocates at least one code page per WebAssembly module and retains several times the raw Wasm size for its metadata and compiled machine code. Runtimes that emit large amounts of JIT code alongside many background threads (such as `.NET` under `dotnet watch`) can hold several gigabytes of browser RAM while the container itself reports a few hundred megabytes, and V8 only reclaims most of that space after the container exits.

### Persistent translation cache

The first container you start on a return visit can reuse code that Cauldron translated last time. The translator saves each WebAssembly module as a pack. A pack includes a custom section named `seen` that records which addresses programs reached. The translator uses that history when it generates more code for the file.

1. When the runtime creates a container or starts it for the first time since the runtime launched, the kernel thread asks the [cache worker](../machine/src/packs-worker.ts) for packs that match the image. The worker finds its layers in `image-<id>.json`.
2. Startup waits up to one second for the packs. A pack that arrives later can still help the next program.
3. When a program reaches new code, the cache worker starts a separate translator worker. That worker uses considerable memory, so it exits once translation finishes. New translations form separate packs. Each additional pack for a file requires more new code than the previous one, limiting the file to about 15 packs.

#### Matching a pack to an image

The [pack name](../machine/src/packs.ts) starts with the image layer ID. The rest of the name identifies the file's position in that layer, processor architecture, addresses, offset and process `memory_mode`. The worker uses the layer prefix to find candidates for an image.

Each translator build also has its own cache folder, named after the digest of `translator.wasm`. Builds can differ in how they assign registers, so they can't safely exchange packs. Cauldron removes folders for old builds. Under Node.js it waits a day because different worktrees can use different builds.

#### Storage limits

The browser stores packs in Cache Storage. Under Node.js, worktrees and tests share `.cache/packs` in the repository by default. Set `CAULDRON_PACKS` or the runtime's `packs` option to use a different folder.

The worker loads up to 48 MiB of packs per image, starting with the most recently used. When the disk cache exceeds 256 MiB, Cauldron deletes the least recently used packs first. A missing or damaged pack can slow down startup. It doesn't prevent the program from running. Runtime snapshots omit the cache.

Keep the cache writable only by trusted code. A pack contains executable code that other containers can reuse.

#### Reusing compiled machine code in the browser

Loading a WebAssembly module still costs time if the browser has to compile it again. Chrome can cache machine code for a module it fetched. To make a pack available through a URL, the page calls `keepMachineCode` to register a service worker. Only a window can register it.

The service worker (`packs-service.ts`) serves `packs/CACHE/NAME` from Cache Storage. Its scope is `packs-worker.js`, so it handles only that worker's requests. V8 hands off the compiled code after two seconds with no new compilation, provided the worker that fetched the module is still alive. For that reason, the cache worker stays alive as long as the runtime.

On the next visit, V8 can reuse optimized functions immediately and compile the other previously used functions as the pack loads. Node.js retains modules without this machine-code cache. In measurements of `python3 -c 'print(1)'` in the first container of a visit, CPU time fell from 1.5 seconds on a first visit to 1.3–1.4 seconds with cached translations and 1.0–1.2 seconds with cached machine code.

### Emulator imports and exports

The emulator uses `env.memory` for process memory and `env.shared` for shared memory. A small hand-written module provides the second memory because Rust can address only one. The kernel instance supplies `linux_1.*`. The following imports let the emulator work with the translation cache and the host.

| Import | Purpose |
|---|---|
| `jit.install(address, length) -> i32` | Compile and instantiate a module from process memory. The module populates its own table slots. Returns 0 on success, 1 for an unusable module or 2 when translation is disabled and the emulator should interpret all code. |
| `jit.map(start, length, key, file, offset, memory_mode)` | Register a code mapping. Both `key` and `offset` are `i64`. The `file` argument is zero or points to the output of `file_id` followed by a 32-bit path length and up to 204 path bytes. |
| `jit.find(address) -> i32` | Install a cached translation for this address if available. Returns 1 if the slot now contains code. |
| `host.log(text, length)` | Log a diagnostic such as an emulator panic. |
| `host.trace(number, arguments, result)` | With `--strace`, report a system call that the emulator handled itself. The arguments pointer addresses six 64-bit numbers. The result is an `i64`. Without tracing this call has no effect. |
| `host.call(number, a0, …, a5) -> i64` | The same as `linux_1.call`, for calls that the emulator makes for itself, such as reading the program file. `--strace` does not show them, filters of `seccomp` do not see them, and the kernel does not ask whether the program may use the addresses. So everything with an address in the emulator's own memory has to go here. The kernel exports it as `linux_1.own_call` |

Translated modules import `env.memory`, `env.shared`, `env.table`, and helper functions of the emulator under `emulator.*`: `arm64_step(cpu, pc)` runs one instruction in the interpreter, and returns what a region returns. `env.refresh()` is a JavaScript function that does nothing. V8 only notices that another thread has made a memory larger when it calls JavaScript, and until then atomic instructions, copies and `memory.size` use the old size. So an atomic instruction beyond `memory.size` calls this first.

It exports its table, and:

| Export | Called when |
|---|---|
| `start()` | A new program starts in an empty memory. The emulator gets everything else with `linux_1.exec_info` |
| `resume(cpu)` | A new thread starts, or a held or saved thread goes on |
| `forked(cpu)` | The memory is a copy of the parent's, and this is the child |
| `trapped(signal) -> i32` | wasm code trapped outside the kernel. See below |
| `ranges(to, limit) -> count` | Which parts of the memory are in use, as pairs of start and length, 32 bits each. For saving and cleaning. Returns how many there are. If there would be more than `limit` or 4,096, parts that are close to each other count as one |
| `pages() -> address` | Where the bytes are that say what the program may do with each page |
| `counters() -> address` | For `--stats`, and may be missing. The address of 64-bit numbers: how often the interpreter ran code up to the next jump, regions translated, and how often translated code came back to the dispatcher. They belong to the thread, or to an earlier one that had its place |

`start`, `resume` and `forked` never return. A program ends by a trap, like all wosix programs.

- Stacks: the emulator finds its own stack, which is right below the thread's CPU state. The worker only passes `cpu`.
- First call: every thread that starts to run calls `linux_1.attach(cpu)` before anything else, also after `resume` and `forked`. So the kernel always knows where the state of each thread is, and the emulator knows its flag and its window.
- An instance can be used again. `start` writes all of the emulator's static data anew, so it does not matter that the memory was cleared. An instance for another thread, or for the child of a `fork`, can be created before or after the memory has its contents.
- `trapped`: the worker catches the error and passes a signal: 11 for an address beyond the end, 7 for an atomic access that is not aligned, 4 for everything else. If the program goes on, `trapped` returns the address of the CPU state, and the worker calls `resume` with it: because it has a handler, or because the instruction only has to run again. Otherwise the program ends inside `trapped`.
- A memory that has just grown: V8 lets a thread use the old size for a while after another thread has called `memory.grow`. Then atomic instructions, `memory.copy` and `memory.fill` trap in the new part, while ordinary loads and stores work. `memory.grow(0)` makes a thread look again. The emulator does that when it takes the lock of its memory map or gets memory from its heap, and `trapped` has the program's instruction run again. If a memory grows just while a worker receives it, Node 25 never tells this worker, and the old size stays. So `Kernel` in `machine/src/kernel.ts` calls `memory.grow(0)` once for each memory. Chromium 159 told the worker in all of 2,400 tries.
- How often a memory grows: as rarely as possible. For each `memory.grow`, also by 0, V8 interrupts all workers with this memory, even those that sleep in a call. Each of them also gets new buffers for all shared memories that it has, and V8 counts those as new data. The kernel thread has all memories, so with 60 of them, 10 calls a second made it collect garbage 6 times a second. So the emulator looks at `memory.size` first, which can be too small but never too large, and starting a program needs no `memory.grow` in a browser. Each of them then writes the new size into every module that it has, and translated code is ten thousand modules in a program such as `dotnet watch`. The kernel once asked for the size like that for each pointer behind the shared window, and that took more time than the program. So the kernel looks at address 20 of the process instead. It writes the size of the shared memory to the last 4 bytes of its page 0, where a new thread looks whether it knows that size already. And a process's memory grows by an eighth at least.
- A place for lists: the first 64 KB are never mapped, so the worker can have `ranges` write to their first half. It clears all of them afterwards, because an instance that has not run anything yet has its stack at their end.

## Linux system calls

When a Linux program opens a file, the emulator hands the system call to Baba Yaga. The program sees the familiar Linux result, such as a file descriptor or a negative error number. The [system call table](linux-calls.md) lists supported calls and exceptions.

The emulator uses `linux_1.call(number, a0, a1, a2, a3, a4, a5) -> i64`. The call number is 32 bits. The six arguments and the result are 64 bits.

- The numbers are Linux's generic ones (`asm-generic/unistd.h`, the arm64 table), for all architectures. For x86-64, the emulator translates the number first, and turns old calls such as `open` into new ones such as `openat`.
- Structures have the layout of the process's architecture. The kernel knows it from the program file. Nearly all are the same on both; `stat` and `epoll_event` differ.
- An unknown call returns `-ENOSYS`. A known call with something unsupported fails with the error Linux would use, and is never silently ignored.

The emulator handles these itself, because they are about the program's memory and registers: `mmap` `munmap` `mprotect` `mremap` `madvise` `brk` `msync` `mincore` `mlock*` `munlock*` `clone` `rt_sigreturn` `sigaltstack` `set_tid_address` `exit` and `/proc/self/maps`. Everything else goes to the kernel.

`io_setup` and `io_destroy` need both sides. The results of asynchronous reading and writing are in a ring in the program's own memory, whose address is the name of the context, and libaio looks there itself. The emulator maps the ring, and passes its address and length to the kernel as the third and fourth argument of `io_setup`. `io_destroy` returns this length to the emulator, which removes the mapping. The kernel does all the work in `io_submit` (`kernel/babayaga/src/linux/aio.rs`). After `fork`, the child has a copy of the ring, but as on Linux, the context stays with the parent.

Filters of `seccomp` belong to threads, and the kernel asks them at the start of `linux_1.call`. They look at the registers in the CPU state and not at the arguments of `linux_1.call`, because an x86-64 program expects its own numbers there. If a filter ends the thread but not the process, `linux_1.call` returns the smallest number there is, and the emulator does what it does for `exit`. The next number stands for EINTR from a filter: after the usual one, the emulator would make the call again. No filter sees what the emulator does by itself, nor the calls that it makes with `host.call`: an x86-64 program can still use `poll`, `select`, `alarm`, `time`, `getdents` and `utimes` when its filter refuses them.

`clone3` returns `-ENOSYS`, as in a Docker container: Docker's seccomp filter cannot look at its flags, so it does not allow it. The C libraries use `clone` then.

### Emulator calls to `linux_1`

| Call of `linux_1` | Purpose |
|---|---|
| `attach(cpu)` | The first call of every thread. The kernel remembers where the CPU state is, and fills in `flag` and `tid` in its `Control` (`cpu/crates/guest/src/lib.rs`) |
| `check_in() -> i32` | For a thread that saw its flag. May end the thread or hold it for a pause. Returns 1 if there is a signal to take |
| `take_signal(to) -> i32` | Takes the next signal with a handler and updates the blocked signals as Linux does. Thread signals precede process signals. Within each group, faults take priority, then the lowest signal number. Clears the check-in flag when no work remains. Returns a bitmask. Flag 1 means the kernel wrote a `Delivery`. The [debugger flags](#debugging-with-ptrace) are 2 for single stepping and 4 for stops before and after calls. Without a delivery, only the debugger flags remain, or 0 if neither applies. If `Delivery.signal` is 0 and `pid` is nonzero, the [vfork](#vfork) child with that PID was killed. For a [request from another process](#requests-between-processes), `Delivery.signal` is -1 and `pid` defaults to 0. If `Delivery.signal` and `pid` are both 0, a process stop ended the interrupted call with its result in `done`. Linux does not restart every call after a stop |
| `take_request(to) -> i32` | Says what another process wants from this emulator. Fills in a `Task`. Returns 0 if nobody wants it any more |
| `answer(result, data, length) -> i32` | That is done now. `result` is 0 or minus an error, and the data is what the other process gets. Returns 1 if a debugger has changed the registers in the middle of a call: then the call is not made again |
| `fault(signal, code, address)` | The program did something wrong. Queues a signal that cannot be ignored. If there is no handler, or after `vfork`, the process ends |
| `stop_at_call(what, status) -> i32` | Only for a thread that stops at calls: it is going to make one (0), or that is over (1). And for every thread that is going to end with a status (2). Returns 1 if a debugger wants to see that. Then `take_signal` stops the thread |
| `exec_info(to, length) -> i32` | The arguments, environment and file name of the new program, in the layout of wosix's `getargs`, followed by the file name. Returns the size, and writes nothing if there is not enough room. The emulator has the kernel write this directly to its place on the stack, and the kernel remembers the place. Programs such as nginx write a title for `ps` there, and `/proc/PID/cmdline` shows it: every thread copies the texts again before it goes to sleep |
| `is_secure() -> i32` | 1 if the program has other rights than its caller, for `AT_SECURE`: the set-user-ID bit or the capabilities of its file have given it some |
| `program_fd() -> i32` | Opens the program file, for the loader. The loader closes it again |
| `file_id(fd, to) -> i32` | Six 64-bit numbers: the four of the identity of the file's contents, see "Reusing translated code", then the device and the node as in `stat`. Returns 1 and writes nothing for `/dev/zero`, which is mapped like memory without a file, and -ENODEV for everything else that Linux cannot map |
| `file_path(fd, to, size) -> i32` | The path of an open file, as in `/proc/self/fd`, but also where nobody has mounted `/proc`. Returns its length. A longer path is cut off |
| `start_thread(cpu, tid_address) -> i32` | Starts a worker that calls `resume(cpu)`. Returns the thread's number, and also writes it to `tid_address` first, if that is not 0 |
| `exit_thread(status, release)` | Ends this thread. Writes 0 to `release` once nothing uses its emulator's stack any more. If it was the last thread, the process ends with this status. The emulator has already cleared `clear_child_tid` and woken whoever waits for it |
| `hold_others(is_held) -> i32` | 1: all other threads in this memory rest, and this returns when they do. 0: they go on. See below |
| `fork(cpu, ranges, count) -> i32` | Copies the process. The child's worker copies these ranges and calls `forked(cpu)`. Returns the child's number after the copy |
| `vfork() -> i32` | From here on, this thread runs as a new child process, in the same memory. See below |
| `poke(tid)` | Sets the check-in flag of another thread of this process |
| `reserve_memory(bytes) -> i32` | Before making more private pages writable, including heap growth. Returns 0 or `-ENOMEM`. The emulator keeps existing mappings on refusal |
| `shared_map(fd, offset, length, flags) -> i32` | Returns an address in the shared window, or minus an error. `fd` is -1 for anonymous memory |
| `shared_unmap(address, length) -> i32` | Ends the use. The kernel writes the contents back if they belong to a file |

Every parameter and result is an `i32`, except for these, which are `i64`: the arguments and the result of `call` (its number is an `i32`), `address` of `fault`, and `offset` of `shared_map`. wasm refuses to connect functions whose types differ.

An address in the shared window is negative as an `i32`. As in Linux, results from -4095 to -1 are errors, and everything else is an address. `flags` of `shared_map` are the protection bits of `mmap`: 1 to read, 2 to write, 4 to execute. `shmat` goes to the kernel as an ordinary call, and returns an address in the window too. So does `msync` for such an address.

If `shared_map` returns `-EOPNOTSUPP`, a private copy is enough, and the emulator reads the file into the process's own memory. If it has no room for one, it asks again with the flag 8, and the kernel shares the file. [Shared memory](#shared-memory) says when that is the case.

`attach` can come more than once for a thread: after `vfork` and at its end, because the thread's number changes.

`execve` fails with `ENOENT` if the program's interpreter (`PT_INTERP`) does not exist, and with `ENOEXEC` if the file is not a program. The kernel has to notice that before the old program is gone. If the emulator cannot load a program, it ends the process with status 127.

When the emulator needs to run a signal handler, `take_signal` fills this 80-byte `Delivery` record. The offsets below are in bytes.

```
Delivery, 80 bytes
  0 signal i32      4 code i32       8 pid i32       12 uid u32
 16 status i32     20 reserved      24 value u64     32 address u64
 40 handler u64    48 flags u64     56 restorer u64  64 old_mask u64
 72 done u64
```

`old_mask` is what the signal frame has to restore. After `ppoll` or `sigsuspend`, that is the mask from before the call.

The `done` field records partial progress, such as how many bytes a `write` transferred. A nonzero value becomes the result and prevents a retry. A socket operation with a timeout uses `-EINTR` because Linux leaves that call interrupted even with `SA_RESTART`.

For `CLONE_PIDFD`, the emulator calls `pidfd_open` for the child. It sets flag bit 31 so the descriptor can still refer to an exited child if another thread has already waited for it.

### Signals

A signal can stop a thread, end a process or make the program run its own handler. The kernel decides which action applies. The emulator has to preserve the interrupted program's registers when a handler runs.

- The kernel handles signals that end, stop, continue or do nothing. It only raises the flag for signals with a handler.
- A call that a signal interrupts returns `-EINTR`. The emulator then calls `take_signal`. If there is a handler with `SA_RESTART`, and the call is one that Linux restarts, the emulator goes back to the instruction before it builds the frame. If there was no handler after all, it repeats the call.
- The kernel calls `process::take_signal` before running a handler, in `rt_sigtimedwait` and when a program reads from `signalfd`. A timer may be waiting for the program to consume the signal.
- `fork`, `vfork` and `start_thread` also return `-EINTR` if the thread has a signal to take. So a signal for a whole group, such as from Ctrl-C, cannot miss a new process. The emulator makes them again after every handler, as Linux does.
- Interruptible calls must be safe to repeat. The `Thread` structure preserves state such as the number of bytes written and the deadline, even if a pause or save discards the call stack.

**Why `fork` pauses other threads.** Copying memory takes about 1 ms per 8 MB. Without coordination the child might see a later write without seeing an earlier one. If the process has ever had other threads, the emulator calls `hold_others(1)` before the copy and `hold_others(0)` afterwards.

The other threads stop at check-ins and retry interrupted calls when released. A parked thread stays parked. A thread acting for a `vfork` child also participates. The emulator waits to acquire its own locks until the threads have stopped so that no thread blocks on a lock it needs to reach a check-in. If two threads try to copy simultaneously, one gets `-EINTR`, pauses and retries.

### vfork

Starting a child process just to replace it with a new program would waste a copy of the parent's memory. `posix_spawn`, Go and Python use `clone(CLONE_VM | CLONE_VFORK)` so the child can temporarily share that memory while the calling thread waits.

1. The emulator saves the parent's registers and calls `vfork`. The kernel creates a child process and transfers the calling thread to it.
2. The thread runs as the child, with its own file descriptors and process ID, in the parent's memory. Signal delivery waits until the child releases the thread.
3. On `execve`, the kernel starts the child's new program on another worker. On `exit_group`, it ends the child. Either way, the original thread returns to the parent.
4. The emulator restores the parent's registers and returns the child's process ID as the result of `clone`.

Sharing a thread affects signal delivery, termination and the creation of other threads.

- Signals for the calling thread wait until it returns to the parent. Signals for the child wait until it has a program of its own.
- Killing the child sets the thread's check-in flag. The kernel reports signal 0 and the child's ID through `take_signal`, and the thread returns to the parent.
- If the parent is killed, it waits for the child to release its thread. Linux ends the parent immediately. Process 1 is a special case in Cauldron because its termination also ends the child.
- When another process terminates a thread, the thread exits only at `check_in` or `take_signal`. This lets other threads in the parent finish operations such as `fork` and release locks the child needs.
- The child can call `fork` or `vfork`. Trying to create a thread while borrowing the parent's thread returns `EAGAIN`.

### Requests between processes

A debugger may need to read a different process's memory. The debugger's worker can only access its own process, and the target's emulator owns its memory map. The kernel sends a request to a thread in the target process and suspends the caller until that thread replies.

This is how Cauldron implements access through `/proc/PID/maps`, `auxv`, `mem`, `process_vm_readv` and `process_vm_writev`. See `kernel/babayaga/src/process/requests.rs`.

A target thread handles requests at `check_in` or `take_signal`, the same points where it can pause. Even a parked thread or one in a stopped process can handle a request and return to its prior state. A blocking call resumes by retrying, just as it would after a pause.

- For a memory read or write, the kernel checks the emulator's permissions byte for each page. As on Linux, `/proc/PID/mem` can write to pages that the program can't modify, while `process_vm_writev` respects write permissions. Cauldron treats a `PROT_NONE` page as unmapped.
- For other requests, `take_signal` returns the special signal −1. The emulator reads the request with `take_request`, responds with `answer` and calls `take_signal` again.
- To avoid deadlock, a waiting caller can also handle incoming requests. If its emulator must handle one or the thread needs to park, it withdraws its pending request and retries later.

An open `/proc/PID/mem` file reads as empty after `execve`. The new program may have privileges the old one lacked.
- Who may: as on Linux the same user, if the program has not said with `PR_SET_DUMPABLE` that nobody may, or whoever has `CAP_SYS_PTRACE`. It makes no difference who has started the program, as with 0 in `/proc/sys/kernel/yama/ptrace_scope`. Most PCs have 1 there, which only allows it for the program's parents: then nobody could attach a debugger from a second terminal without `sudo`.

```
Task, 560 bytes
  0 wish u32       4 number u32      8 start u32     12 length u32
 16 data, 544 bytes
```

| Wish | What the emulator does |
|---|---|
| 1 | The kernel has just written `length` bytes from `start` on, where the program has code. No translation of that may run any more. It has an empty answer. The same comes, without anybody who waits, after a program has written to its own code with a call |
| 2 | Writes a file, and answers with the text: `number` is 0 for `maps`, 1 for `smaps` and 2 for `auxv` |
| 3 | Answers with one set of the registers of this very thread: `number` is that of `NT_PRSTATUS` and so on, and the layout is that of Linux |
| 4 | Changes the first `length` bytes of such a set to `data` |

### Debugging with `ptrace`

gdb, lldb, Delve and `strace` control programs with `ptrace`. `kernel/babayaga/src/process/trace.rs` knows who debugs whom and why a thread is stopped, and `linux/ptrace.rs` has the calls. `tests/guest/ptrace*.c` compare all of it with real Linux, and `tests/images/debuggers.ts` has the programs themselves.

- A program that nobody debugs pays nothing for it. Translated code knows nothing about debuggers. The kernel only looks when a thread comes in anyway.
- A stopped thread rests in `check_in` or `take_signal`, as in a pause, and answers what its debugger wants to know. `wait` returns the stop to the debugger.
- A breakpoint is an instruction that the debugger writes into the code, with `/proc/PID/mem` or `PTRACE_POKEDATA`. This is wish 1 from above: the emulator throws away the translations of these bytes before the debugger gets its answer. The next run translates the code again, with the breakpoint in it, and that ends in SIGTRAP. There are no breakpoints in hardware, so a debugger cannot stop when a variable changes, except by single steps.
- Single steps: `take_signal` adds 2, the emulator interprets one instruction, and calls `fault` with SIGTRAP.
- New threads and children get the same debugger if it has asked for that, and stop before their first instruction. As the child of a [vfork](#vfork) has no thread of its own, `vfork` then returns `ENOSYS`, and the emulator calls `fork` instead. The parent waits all the same until the child has its own program.
- Who may: like everybody who wants something from another process, see above. So `--cap-add SYS_PTRACE` is only needed for programs of other users, and nobody can reach another container. `personality(ADDR_NO_RANDOMIZE)`, which Docker refuses, works, because addresses are never random here.
- Stops at calls, for `strace`: `take_signal` adds 4, and the emulator calls `stop_at_call` before and after each call. Before a call, `pc` goes back to its instruction while the thread is stopped, so it can also be saved there. A call that only a pause interrupts does not count twice.
- Code that a debugger has written to counts as changeable from then on, because the interpreter for x86-64 keeps what it has decoded.
- Differences: the debugger is a process, and not a single thread of it. The registers of programs for wasm fail with `EIO`. `PTRACE_O_TRACEEXIT` says nothing about threads that SIGKILL ends, and an interrupted call always has ERESTARTSYS or EINTR as its result.

### Futex wait queues

One thread can wait on a futex while another wakes it. The two threads must agree on which memory the futex belongs to. For a private futex, the kernel uses the process memory and address. For a shared futex, it uses the container and offset in shared memory, so processes in different containers never share a wait queue. As on Linux, callers must agree on `FUTEX_PRIVATE_FLAG` even at the same address. See `futex.rs` for how the kernel avoids missed wakeups.

### Shared memory

Two processes in a container can map the same bytes. Cauldron keeps those bytes in the container's shared memory. This covers anonymous `MAP_SHARED` mappings, `memfd`, files in memory such as `/dev/shm`, and System V shared memory.

For shared mappings of other files, the kernel reads the file into shared memory and writes changes back on `msync`, `munmap` and process exit.

- `read` and `write` use the same bytes. While a file is in the shared memory, both go there. Databases such as LMDB and bbolt can only read their mapping, change the file with `write`, and expect to see that at once.
- A private copy is enough if the mapping can only be read, the file's data is still that of an image (`FileSystem::is_from_image`), and nobody has it open for writing. If the process has no room for the copy, it gets the shared file after all: a Java server with a heap of 2 GB maps the 140 MB of a second Java. The C library maps its tables like that, and without this exception many programs would run in the slower shared mode. If somebody changes the file later, the copy stays as it is. Docker does the same, tested with overlayfs. For files that are not from an image, Docker shows later changes, no matter when the file was opened for writing. In one case we differ from Docker on purpose: a descriptor that was opened on a file of an image before the first change gives Docker's programs the old contents in every later mapping, although `read` returns the new ones. With us, a mapping that is made after the change has the new contents.
- There are two copies of the mapped part of a file: one in the shared memory, and one in the file system. A call that changes the file changes both. What a program stores in the memory only gets to the file system on `msync`, `fsync` and `sync`, when somebody looks for holes in the file, and when nobody maps that part any more. That includes the end of a process, no matter how it ends. Nobody notices a store, so the kernel finds changed pages by a sum over each of them: see `kernel/babayaga/src/shared_memory/files.rs`.
- Two containers that map the same file of a volume only see each other's changes after they were written back, and only in parts that they map after that. The same is true for the host.
- A store can be lost in one case: the browser ends a worker that does not answer, it was the last process of its container, and nobody has called `msync`. Then nobody is left who could read the shared memory.
- Behind the end of a file there are zeros in the memory, and Linux sends SIGBUS. What a program stores there never gets to the file.
- `mremap` makes the mapping of a file longer if the place behind it is free. The kernel keeps room there for as much as the file has, and at least 256 KB. It never moves shared memory, so otherwise the result is `ENOMEM`.
- Nothing in it can move, because all processes see it at the same address. An address that the program asks for only works if it is that one, or another name for it, see below.
- When the 960 MiB shared memory is full, `mmap` and `shmget` return `ENOMEM`. A mapping that can only be read becomes a private copy instead, if nobody has the file open for writing. The kernel clears pages before it hands them out again, also after a restart of the container.
- `memory.size` can be too old in a thread that did not grow the memory itself. `memory.grow(0)` returns the right size, tested in Node and Chrome. The kernel asks for it before it says that an address does not exist.

Semaphores and message queues of System V are in the kernel. Like the segments, they belong to the container, and are gone when it ends. The limits are those of Linux, with two more: a container has at most 1,048,576 semaphores, and 64 MB in messages. `kernel/programs/calls/ipc.c` compares all of them with real Linux. A message queue of POSIX is a file in `/dev/mqueue`, and its messages are part of that file.

A process starts in private mode, where translated code does not know about the shared memory. The first shared mapping switches the whole process to shared mode: all tables are cleared, and new translations compare every address with `0xC000_0000`. That call only returns when no other thread of the process runs old code any more.

The same memory twice: a wasm memory has no second view, but on Linux, every mapping has addresses of its own. Programs rely on that: .NET writes code through one mapping, runs it in another one, and finds each of them again by its addresses. So if a process maps a part of a file again that it still has, or attaches the same block again, it gets another name for the same place: `n * 2^35 + place`, with the first `n` from 2 to 4095 that is free (`guest::named_place`, `linux::views`). Everything that a program does with such an address happens at the place: ordinary and atomic access, futexes, and arguments of calls. `munmap`, `mprotect` and `/proc/self/maps` know each mapping by itself.

- The first such name gets the process into a mode of its own (`memory_mode::NAMES`). There, the check that translated code always makes for an address ignores these bits. So this costs nearly nothing, and nothing at all in other processes. But in this process, a wrong address with such bits can reach another mapping of its own instead of being an error.
- Code only runs in the first mapping. Return addresses have to be in the mapping that the program knows. So a second mapping that is executable from the beginning gets the same address as the first one, and is one more use of it. The same happens if all names are taken. The emulator counts these uses, and `munmap` ends one of them. Until the last one ends, the program may do everything that any of them allowed.
- `MAP_FIXED` only works where the memory already is, by any of its names, and fails with `ENOMEM` everywhere else.

Only what the process has mapped itself: all processes of a container see the same shared memory through the window, also what only others have mapped. So for each place in the window, the table of pages says what any of the process's own mappings allows there, as for its own memory. The interpreter, translated code and the kernel look there before each access to shared memory. An address where the process has mapped nothing, or no longer, is `SIGSEGV`, and `EFAULT` in a call. Two mappings of one place with different rights share the larger ones.

Access to other memory pays nothing for this. A loop that only reads shared memory takes half as long again. In Postgres 17 with everything in its buffers, that was about 3 % for index lookups, updates and full scans.

`tests/guest/mapped_twice.c` compares this with real Linux, and `kernel/programs/calls/mapped.c` all kinds of mapped files.

## Baba Yaga compatibility layer

[Baba Yaga](how-it-works/kernel.md) is Cauldron's Linux compatibility layer (called the kernel in internal code and file paths). It implements the process, file and socket operations that programs expect from an operating system. Each program worker uses its own instance of `babayaga.wasm` with access to the same shared runtime memory. This lets one process write to a pipe while another reads it, even when a third is waiting for disk access. See the [implementation guide](../kernel/README.md#kernel-implementation) and the [Linux system call table](linux-calls.md).

### Container slots and namespaces

Each container has process IDs starting at 1, mounts, a host name and terminals. It has its own network stack by default. [Network sharing](#gossamer-virtual-network) lets containers use the same stack. A process belongs to one container throughout its lifetime. Signals, `wait`, `/proc` and process groups stay within that container.

The kernel has 64 container slots. To free a slot the kernel thread can evict a stopped container whose files are on disk. `start` reopens it from storage, as after a restart.

### Thread state during pauses

A process has any number of threads, up to 512 in the whole machine. Each has its own slot, kernel stack, blocked signals and pending signals. Each running thread occupies a worker. [Parked threads](#worker-and-memory-pools) can give theirs back. The open files belong to the process and have a lock.

Pausing must be invisible to the program. A thread may be waiting for input when the runtime pauses a container. The kernel interrupts the wait with `EINTR`. On resume the emulator retries the call unless a signal arrived. For Wasm programs the kernel handles the retry itself. Two fields let the thread pick up where it left off.

- `Thread::deadline` is the time until which it waits.
- `Thread::progress` says how much it has done. The next attempt goes on from there. If a handler runs instead, this number becomes the result of the call, as on Linux.

Both are forgotten when a call has any other result, and when a handler begins. A call that would do something else after a signal than after a pause asks `attention::has_news` which one it was.

### Worker and memory pools

To start programs quickly, the runtime keeps idle workers and memory available for reuse. To stay within the browser's memory limit, it also needs to release resources when programs go quiet.

- The kernel thread manages the pool. The main thread of a process runs on the worker associated with its memory, so it can reuse Wasm instances and translated code.
- Idle workers sit in their event loop, so that they can receive memories by message.

#### Starting workers after the page loads

The editor can stay open longer than the server that delivered it. A command you run tomorrow still needs worker scripts and Wasm modules that match the running build. At startup, `platform.takeAlong` saves copies for program, file, image and translation workers as `blob:` URLs. Child workers inherit them.

- **Packaging.** `machine/build.ts` bundles each script with its dependencies. Add any new worker that starts later to `LATE`. The worker that stores translation packs starts with the runtime because its cache depends on the original URL. The browser extension already has local copies of its files.
- **Version checks.** The build embeds file digests in the scripts that load them. If the server changes builds during loading, the runtime rejects mismatched files and asks you to reload.
- **Missing script.** A worker that fails before loading (`NotLoaded`) hasn't touched shared state. The pool retries for 1.5 seconds. After that, only the affected program exits and its output explains why. A files worker retries on demand. Tests also observed three missing scripts after Chrome had spent a minute with a full disk.
- **Crash after loading.** The worker may already have changed kernel memory. The runtime stops the entire machine.

#### Reusing memory after a program exits

The worker clears the ranges a program used before giving its memory to another program in the same container. For ranges totaling more than 64 MB, the kernel thread releases both worker and memory. V8 can make 256 MB writable even when a program touches only a few pages. Clearing every page would allocate physical RAM for pages the program never used.

- Browsers free a shared memory when they collect garbage, but they do not see how large it is, so they do not collect. `platform.freeMemories` makes them do it, after memories were given up. In Chrome, it creates a buffer of 3 GB, and gives it back at once. V8 collects before it creates one of more than 2 GB, and Chrome gives it no RAM. On Linux that could be the last of the limit. So when the page is nearly full, it asks for 31 GB. Chrome creates none above 16 GB, and says so before it takes anything (`MaxGigaAllocationSize` in PartitionAlloc). But V8 collects several times before it gives up, and that takes longer.
  The files that the translator has read, and the code of a removed container, are shared memory as well, so those who give them up call it too.
- On `pagehide`, the page wakes all workers (`farewell.ts`), even on navigation. Chrome reuses the tab's process across reloads, with about 120 wasm memories. It forcibly ends workers in `Atomics.wait` after 2 s and can keep their memories until the tab closes. The same can happen if a parent exits before its workers. A few reloads with 40 programs could exhaust the pool. The page sets a shared word, the threads leave their workers as when restoring a moment, and the kernel thread ends the workers. The page waits up to 300 ms (60 to 70 ms in tests). The browser did not cache pages running a machine. File writes keep the same guarantees. See `tests/story/reloads.ts`.
- If the browser refuses memory despite available room, programs retry for up to 20 s and request garbage collection twice a second (`patience.ts`). The kernel, disk, files, images and engine do the same at startup. After 1 s, `waitsFor` shows the delay in the container row. On timeout, the program output or page explains what to do. Subsequent programs wait only 2 s until memory becomes available. A new container waits up to 5 s (`roomPatience`) before its first program if memory is still unavailable or Cauldron is full, in case another container stops. The row shows the wait and the reason if startup fails. See `tests/story/no-memory.ts`.
- Chromium on Linux counts the full size of writable memories. The page limit is 8 GB with up to 16 GB of RAM, 16 GB with up to 32 GB and 32 GB above that. macOS has no such limit. A memory never shrinks. The 4 GB default for idle memories (`maxIdleSize`) leaves room to reuse two 1.5 GB memories from a Go build. A detected limit caps the default at a quarter of that limit. The pool keeps the most recently used memories first and reuses one above 512 MB only for programs it ran before. After a refusal it discards all idle memories and makes no spares for 10 s. A worker that cannot grow its memory requests the same cleanup (`needs-memory`) and waits before reporting `ENOMEM`.
- Everything that makes a memory larger goes through `Room.enlarge` (`room.ts`), which counts, waits, and stops before the limit. Emulated programs call it through `host.enlarge`, and never use `memory.grow` themselves. `tests/story/memory-limit.ts` fills a browser, also with a smaller limit.
- The pool keeps up to 16 idle memories by default. Only the most recently used container can bring the total above eight by requesting spares. The [idle workload test](../tests/story/rest.ts) measures CPU use across 13 services and background jobs.
- For a new program, the kernel thread prefers an idle worker that ran the same program before.
- **Idle workers and memories.** The pool releases unused workers and memories after 20 seconds (`idleTime`). A build can leave 16 memories plus workers holding compiler code. Only containers that recently started a program receive spare memories.
- **Translations.** A container with more than 64 MB of translations and no new ones for a minute starts with an empty library. Compilers often leave this pattern. A server still translating code keeps the library for its next thread. After five minutes without new translations, the runtime clears any per-container library over 1 MB. Shared translations retain frequently used file code and running programs keep their copies.
- **Isolation.** A program supplies the ranges to clear and can give a wrong answer. The runtime reuses its memory only in the same container.

#### What happens to an idle program

An idle server still needs its sockets and files, but it may not need a browser worker or a full WebAssembly memory. The runtime releases these in two stages. It first saves the state of each waiting thread and frees its worker (*parking*). Once every thread has parked, it can save just the process's private data and release its memory (*sleep*).

**Parking a thread.** Each worker costs about 10 MB. After a long wait, the kernel interrupts the call as if a signal had arrived. The emulator saves the thread state in process memory and marks it `Parked`. When the thread wakes, the runtime assigns another worker and retries the call.

- By default, parking starts after 10 seconds waiting on a futex, `epoll_wait`, `poll`, `nanosleep`, `wait4` or `sigsuspend`. A single-threaded program can also park during a read or accept.
- A busy thread can wait up to two minutes because another worker would need to reload its translated code. See `parking.rs` and the `patience` test option.
- A worker that copied memory for `fork` can retain up to 130 MB from a parent that has exited. It hands off its thread on the next wait longer than four seconds (`ask_to_leave`).

**Putting a process to sleep.** An nginx or PostgreSQL process can occupy 40–75 MB while only 2–4 MB is private data. The rest can include clean image files and cleared pages. When all threads have released their workers and the process has been quiet for a minute, `asleep.ts` can release the memory.

1. The runtime saves private pages. For read-only image mappings identified by `file_parts`, it compares each page with the file. If they match, it records the file and offset and keeps that file open even if the path is replaced or deleted.
2. Shared memory, file locks, timers, open files, sockets and debugger settings remain in the kernel. The process still counts toward the memory slot limit so all processes have room to wake at once.
3. When a thread wakes, the pool supplies a new memory. Its worker restores the process before resuming the thread. Other threads wait for restoration. A debugger or `/proc/PID/mem` request can trigger this too.

**Which processes stay awake.** A thread held by a debugger or `SIGSTOP` keeps its worker. Other waits that require a worker also prevent sleep. The runtime skips sleep if another process retains the memory through a `fork` copy.

A helper that wakes briefly every minute can still sleep between checks. A wakeup resets the idle minute only after more than 15 seconds of activity, including ten seconds waiting for more work. If the process sleeps for less than 20 seconds, its next idle period must be twice as long, up to half an hour.

**Reclaiming cleared pages in an active process.** A Vite server can clear 100 MB after startup and stay active with one request per second. WebAssembly can return those pages to the browser only by releasing the whole memory. Every 30 seconds the pool checks `countWasted` at address 28. With at least 64 MB cleared, it waits for all threads to pause for half a second and leave their workers. It then uses the sleep and wake procedure to move the process to fresh memory. A move delayed Vite requests or keystrokes by 0.1–0.3 seconds in tests, so each process moves at most once every ten minutes.

**If restoration fails.** An unreadable image file or a memory allocation failure lasting over a minute (`wakePatience`) stops the entire process as if it received SIGKILL. The runtime never resumes a partially restored process. For a container's main program or a `docker exec` command the log says “Cauldron had to end this program. It has rested, and did not get its memory back”. A child process reports its exit to its parent. PostgreSQL, for example, can report `terminated by signal 9` and restart. A robust mutex in shared memory held by a lost thread remains locked.

Before saving or restoring a machine, the runtime wakes all processes and waits for `allAwake`. The test options `losesSleepers` and `sleepAfter` exercise failures and timing. With `checkMoments`, the runtime compares each restored memory against a complete copy.

### Memory isolation limits

Treat memory shared within a container as visible to all programs in that container. Cauldron protects against accidental access between processes. A program that compromises its own emulator could still read shared database buffers or other data in `MAP_SHARED`, `memfd`, `/dev/shm` or System V shared memory.

Other processes' private memory and files remain separate. The kernel and other containers have their own isolation boundaries. Cauldron itself keeps sensitive data out of container shared memory.

A mistake is a wrong address. In shared memory, every access looks at all the pages that it touches, and gets a signal if one of them is not the process's own, as on Linux. An access can begin in the last bytes of the process's own page and end in that of another process. `guest/*/wrong_addresses` searches for the secret of another process in all these ways.

A program can change everything in its process's memory: also its emulator's data, its CPU state and the code that the emulator is about to compile. So a hostile program can do whatever its emulator can do, and nothing that comes from there can be trusted:

- **Calls:** the kernel checks every address and every number, no matter which part of the emulator they normally come from. That includes `cpu`, the ranges of `fork`, and addresses in the shared memory.
- **Shared memory:** it only reaches that of its own container, but there all of it, also what other processes share and it has never mapped, whichever user they belong to. It can read and change that, and it can clear flags, so a program can refuse to come in. The kernel then has its worker stopped.
- **Translated code:** a module from `jit.install` gets only the memories and functions that the program has anyway. It is used again only in the same container. What all containers share was made from the file itself, outside of all programs. A program only chooses which addresses are translated.
- **Memories:** what is left in a used memory never reaches another container.
- JavaScript in a worker keeps what it needs outside of these memories. It gets the number of the container from the kernel, never from the emulator.
- Before `host.run`, nobody can stop a worker. So nothing that it does until then may take longer because a program wants it to: it reads the program's file up to 512 MB, it copies the ranges of `fork` only if they are not larger than the memory, and a wasm program's start function has to wait.

Containers share the kernel, as in Docker. So a mistake in the kernel can open the way from one container to another, and into every file that the machine has.

### File readiness and polling

A program waiting for input needs to know which files or sockets it can read. Cauldron implements `poll`, `select` and epoll through two methods of the kernel's `Special` trait.

- `poll()` reports which operations are ready now, without changing the file.
- `watchers()` returns the threads and epoll sets waiting for a change.

After each change, the file calls `watchers().notify(events)` even if `poll()` would return the same result. If no one is waiting, the check reads a single number. The file's own operations can wait on the same list with `Watchers::wait`. See `watchers.rs` for how this avoids missed wakeups.

Each file in an epoll set has an entry in its list of watchers. A notification adds the entry to the set's list of potentially ready files. This lets `epoll_wait` check only files that have changed.

### File events with `inotify`

A file watcher in a container needs to see edits from the editor and other containers that share the volume. `inotify.rs` combines two sources of events.

- The file system reports changes from programs, the host and other containers. The kernel calls `watch(node, number)`. Events tagged with that number arrive at `file_system::report`.
- The kernel reports that a program opens, reads or closes a file. For that, an open file knows the directory and the name where the program found it.

The locks are taken in this order: the file system, the table of watches, the events of one inotify file. So nobody may call a file system while the table is locked. A watch that ends goes on a list, and the file system hears about it from the next call that holds no lock.

Two things differ from Linux. A change to a file with several names reaches the watchers of all its directories, where Linux only tells the directory that the program used. And after the last name of a file is gone, its directory hears nothing about further writes.

### Clocks and timers

- `CLOCK_MONOTONIC` and `CLOCK_BOOTTIME` are the host's clock 1 plus an offset in kernel memory. They begin at 100,000 seconds with the machine, because some programs cannot deal with a computer that has just started. After loading, `clock::go_on` sets the offset so that they continue. All deadlines are on this clock, see `clock.rs`.
- `CLOCK_REALTIME` follows the host's clock 0, which can jump. The kernel takes the digits below a millisecond from the other clock.
- Processor time is the time that a thread did not spend asleep in a call. JavaScript has no better answer. So it is right for an endless loop that never makes a call, and a call that does not sleep costs nothing extra. It begins when a worker gets the thread, and a process keeps its time in `execve`. It is too high while the PC has fewer free processors than threads that want to run, because the time that a thread waits for a processor counts as well.
- Timers for what no thread waits for, such as alarms and `timerfd`, are in one queue for the whole machine. The kernel thread runs them in `host.work`. A thread that waits with a timeout needs none.
- Timers that send signals (`setitimer`, `timer_create`) are in `alarms.rs`. One that repeats only goes on when the program has taken its last signal, so a program that does not get to run is not flooded.

### Terminals

When you type into a terminal, the program in the container reads the other end of a pair of devices. It uses the slave end, such as `/dev/pts/0`. For `docker run -t` and `docker exec -t` the runtime controls the master end. A program such as `tmux`, `script` or `sshd` can open `/dev/ptmx` to create and manage another pair.

| File | What it does |
|---|---|
| `discipline.rs` | Implements the line discipline (Linux's N_TTY), including line editing, echo, `\n` to `\r\n` conversion and Ctrl+C. It works on bytes independently of processes, files and locks. |
| `terminal.rs` | Represents the device pair as `Special` files. Handles waiting, `ioctl`, window size, session and process group ownership, and closing either end. |
| `pts.rs`, `devices.rs` | Populate `/dev/pts` and `/dev` with the devices a Docker container would see. |

For a command started with `TERMINAL`, `terminal::create_for_host(container, owner)` creates the terminal. Then `give_to(process, root)` opens the terminal as the program's file descriptors 0, 1 and 2. The initial settings match a new Linux terminal, including `iutf8` being off.

- The host calls `write_input`, `read_output`, `resize` and `close_run`. The corresponding terminal methods are `input_from_host`, `output_for_host`, `resize` and `hang_up`. The `is_abandoned` check tells the host when no program still has the terminal open.
- The output buffer holds 64 KiB. Once it fills, `write` blocks until half the buffer is free. After the host drains the buffer, new data triggers an `OUTPUT` notification.
- The kernel locks the container's terminal list first, then the individual terminal, then its watchers. It never holds the process table lock at the same time.

### /proc, /sys and limits

Programs read `/proc` and `/sys` to learn about running processes and the system. The kernel generates those files on demand. Each entry in `proc/` or `sys/` specifies a path, permissions and a function that writes the contents. `generated.rs` turns the tables into a file system. `process/look.rs` controls what one process can learn about another.

A read starting at offset zero refreshes the kernel-generated text. Sequential reads use that same text, so a program reading in small chunks gets a consistent result.

- **Process and network data.** The kernel reports processes, threads, runtime, open files, signals, users, mounts, sockets, routes, traffic and configurable `/proc/sys` values. All runtime counts as user time.
- **Hardware and Linux internals.** Files such as `/proc/interrupts`, `/proc/vmstat` and `/proc/softirqs` use the Linux format with zero values. Programs see four processors regardless of the computer's CPU count.
- **Process memory.** The emulator supplies `maps`, `smaps`, `smaps_rollup` and `auxv` for the current process. With permission, a reader can also request the [memory mappings](#requests-between-processes) of another live emulated process. A native WebAssembly process or one that has exited can have an empty `maps` file.
- **Links.** Entries such as `/proc/PID/fd/N`, `exe`, `cwd` and `root` can still refer to a file after deletion. This behavior supports `/dev/stdout`. The kernel remembers the original directory and name. A rename within the directory updates the displayed name. Moving the file elsewhere makes it appear deleted.
- **Restrictions.** As in Docker, programs can't change `/proc/sys` or `/sys`. The kernel hides paths including `/proc/kcore` and `/sys/firmware`. Network settings start with Docker's container defaults.
- Container limits come from `host.set_limit`. Programs see them under `/sys/fs/cgroup`. The kernel enforces `pids.max` on new threads and `cpuset.cpus` on processor affinity. A container over its own memory limit can lose a process.
- Machine limits apply to all containers together. The processor budget leaves the four processor numbers and existing affinities intact. At a check-in, a thread waits for excess processor time to pass, after handling signals and pauses. Native wasm programs can wait only at the end of kernel calls. An uninterrupted wasm loop has no check-in.

### File storage and write durability

If two containers start from the same image, editing a file in one leaves the other unchanged. A volume mounted in both containers lets them see the same edits. The difference is where the kernel looks up the file.

- For the container's root, the kernel checks the container's writable layer (`StoredFiles`) before the image (`ImageFs` from `images/`).
- For a volume, the kernel uses a single `StoredFiles` instance without an image underneath. Multiple containers can mount it.

Both use named files called *stores*. The kernel checks its page cache first. On a miss, the disk worker reads the store from the browser's origin private file system (OPFS) or from an ordinary directory when running under Node.js.

```mermaid
---
title: Reading a file through the kernel page cache
---
flowchart TD
    program["Program"] -->|Read| files["StoredFiles and journal"]
    files --> cache["Page cache in kernel memory"]
    cache -->|Cached data| program
    cache -->|Missing pages| queue["Disk queue"]
    queue --> worker["Disk worker"]
    worker -->|Read| stores["Stores"]
    stores -->|Fill pages| cache
```

The kernel keeps a single page cache for all stores ([`wci-disk`](../images/crates/wci-disk)). Its [default capacity](../machine/src/disk.ts) is 128 MB. Kernel memory never shrinks. A program can read cached pages directly into process memory, even when a different container using the same image first loaded them.

Only the disk worker opens the stores. Other threads queue requests in kernel memory and wait for completion. The worker combines adjacent requests and reads ahead for sequential access. Programs write into the cache first. When 48 MB of data awaits writing, writers have to wait too.

**Write durability for disk-backed files.** A write can reach browser storage before it reaches the physical disk. [The kernel](../kernel/babayaga/src/storage.rs) normally schedules these steps after 50 ms and 5 s respectively. Busy or full disks and write errors can delay or prevent completion.

| Event | Tab closes or browser stops | Power loss |
|---|---|---|
| First 30 s after the first visit to a site | Ordinary write rules below | All site data can be lost, even after a successful `fsync` |
| A program's `fsync` succeeds | Covered changes survive on return. Check the return value. | Covered changes survive a successful flush, subject to the first-visit and file-name limits below. |
| An editor save, `docker cp` into a container or file API write succeeds | The operation has flushed its changes. | Same limits as a successful `fsync` |
| The runtime reports a program's exit, including `docker run` and `docker exec` | Best effort. The runtime reports the exit even if writing fails or takes longer than 2 s. | After the next successful disk sync, normally scheduled within 5 s |
| A child process exits, such as `git commit` in a shell | The kernel requests an immediate write without waiting. This usually takes a few milliseconds. | After the next successful disk sync, normally scheduled within 5 s |
| Other writes | After successful write-out, normally scheduled within 50 ms | After the next successful disk sync, normally scheduled within 5 s |

[Exit reporting](../machine/src/containers.ts) waits up to 2 s for `writeOut` and returns the process result even on a storage error. Programs that need to check for errors should call `fsync` and check that it succeeds. A child process exiting in a terminal triggers `storage::hurry`. Git in most images skips `fsync` for a commit. [Cauldron's Git build](../cli/tools/git) calls it by default. On recovery from an interrupted write, each file system returns to a consistent point in its journal.

- **File names.** A successful `flush` covers a file's contents. Browsers store file names in a separate database. In a power-loss test Chrome lost the names of flushed files that were 27 s old. [`safe-names.ts`](../machine/src/safe-names.ts) therefore keeps 64 empty files (`spare-…`) with established names. Before renaming one for a new volume or container, the disk worker records the change in a flushed log (`names`). After a power cut, startup can replay the log to restore lost names. Existing stores keep their original names.
  - When no spare remains, the worker waits for a new store's name to persist before opening it.
  - `writeNames` creates and removes folders with 12 MB of names to force a LevelDB flush in Chrome and Brave. This depends on the browser's implementation. It can block all file access for the page for 5 to 15 s on a busy disk. New spares, new image layers, an empty stock and renames need it. The first startup batches the engine files. At startup the worker refills the stock immediately if it has fewer than 40 spares or their names are unsafe. Otherwise it schedules cleanup of a nonempty `names` log a minute later. A refill clears the log only if its last entry was over a minute old before the flush and its length stayed unchanged during the flush. Container log names take about 5 s to become durable after a container's first start. This delay puts only the log output at risk in a power cut. See `tests/losses/run.ts --power`.
  - A power cut in the first half minute after the first visit can still lose everything. The page cannot force the browser to write its list of sites with files. In Chrome 159 on a Mac, 11 of 20 cuts at 16 to 24 s lost all data. All data survived 8 of 8 cuts at 30 to 70 s.
  - Damage to cached application files can leave a blank page or an unreadable engine (`Response body loading was aborted`) even when user data survives. `loadFilesAgain` in `editor/web/index.html` requests `/fresh-files` to clear cached copies and reloads at most once a minute. Other web servers need this endpoint too. See the [local server documentation](../server/README.md) and `tests/story/broken-files.ts`.
- `Machine.writeFile` replaces a file's contents in one step, including through hard links. The files worker collects up to 256 KiB at a time. It writes larger saves to a file without a name, then transfers its blocks to the original in one journal record. Both versions need room until then. If the stream breaks or the disk fills up during the transfer, the original stays. A new file gets its name only when complete.
  - The worker checks the path just before replacing the contents and again after flushing them. If the flush or the last check fails, the call reports an error even though the file may already have its new contents.
  - The engine's file API collects whole chunks until it has at least 4 MiB or the stream ends, then calls `Machine.writeFile`. To create a file with permissions other than `0644`, it first creates an empty file with those permissions. If the upload fails, that empty file can remain.
- The disk worker continues serving requests while waiting for a lock. It avoids mounts, paths and processes so it never waits for a caller that may itself be waiting for disk access.
- With `containersInMemory` enabled, changes to container files stay in the page cache. Volumes still use the disk.

### How a container gets its files

The runtime prepares the container's writable layer when you create the container and mounts its volumes each time you start it. This explains why a container can be created successfully and still fail to start because a volume subpath is missing.

1. `create` opens the container's files over the image. It prepares standard entries such as `/dev`, `/proc`, `/etc/hosts` and `/.dockerenv`. These entries are separate from the image and don't appear in `docker diff`.
2. `start` reopens the container if necessary, for example after a page reload. It mounts `/dev`, `/proc` and `/sys`, then the mounts in `ContainerSpec` with parents before children, then files supplied by the engine. Volume mount points may only appear at this stage. Each start creates fresh `tmpfs` mounts.
3. For an empty volume, the runtime copies the image contents at the mount point and preserves ownership, permissions and timestamps. For a subpath mount, it populates that subpath.

While the container runs, `mount` and `unmount` change what programs see on their next system call and what the files worker sees on its next operation. Unmounting leaves an empty directory or file at the mount point. To keep a new mount across restarts, the caller also updates `ContainerSpec`.

An image mounted with `{ type: 'image' }` is always read-only. Containers that mount the same image share one set of files in the kernel.

Two other operations let clients expose an external service inside a running container or copy its files while programs are using them.

- `listen` lets a service outside the container, such as the editor's debugger, listen at a socket path or on a port of `127.0.0.1` inside the container. This doesn't open a port on the computer. The listener ends with the container. Saved moments omit it because the external service might be gone on restore.
- `copyFiles` copies a volume to a new volume or a container's files to a new container based on the same image. Programs keep using the original. The disk worker flushes pending changes and copies from a private [moment](saving.md#disk). A half-written file stays half-written in the copy. If the runtime restores an earlier state before copying finishes, `copyFiles` fails and discards the incomplete copy.

In `machine/src/`, `disk.ts` handles requests on the kernel thread, `disk-worker.ts` runs the disk worker, `stored-files.ts` sets up mounts and `store-copy.ts` implements copying.

**Encrypted storage.** Cauldron can encrypt internal volumes whose names start with a dot, such as `.host` for personal files. After each start, `sealVolume(name, key)` supplies the key to open an encrypted volume. See [local credential protection](logins.md#local-credential-protection).

`machine/src/sealed-stores.ts` applies AES-XTS between the disk worker and browser storage. The kernel, cache and containers see ordinary file contents. Encrypted store names begin with `sealed-`. Changing the encryption setting copies the volume and can be interrupted safely.

#### File damage and recovery

If a container fails to start with `damaged`, Cauldron found inconsistent file system records. [Repair options](#repair-options) depend on whether the damaged files belong to a volume or to the container itself.

The runtime can copy readable volume data into a new volume with `rescueVolume(from, to)`. Using the same name for both repairs the volume in place. `rescueContainer(id)` repairs the container's writable layer.

**What counts as damage.** After an interrupted write, the journal can end with an incomplete record. The normal five-second sync interval helps distinguish a recent interruption from older damage. If valid changes extend more than a minute beyond an unreadable record, the worker treats the gap as damage. It does the same for missing data written more than a minute before the last change. This prevents a single bad record from hiding every later change. Each snapshot records the time of its newest change to distinguish older records from newer ones.

**Repair order.** The repair uses the first method that works.

1. **Recover all changes.** If the latest snapshot is damaged, replay the earlier change records up to the point where that snapshot begins, then apply the newer changes.
2. **Recover the last consistent state.** Apply later changes where they still fit.
3. **Recover individual files.** Skip damaged records, put unnamed files in `lost+found` and assign each disputed block to only one file.

The repair report (`Rescued`) identifies files to check before relying on the recovered data.

- `incomplete` means zeros replaced lost data. For `missing` files, only a name survived.
- `uncertain` marks files whose records overlap or border damage, or whose contents have holes and changed during a gap.
- `gaps` lists periods with missing records and an upper bound on how many files were created then. A lost record can erase every trace of a new file.

The engine stores the summary in `cauldron.rescued` and the names and times in `cauldron.rescued.names`. The editor displays both on the volume or container page and sends a notification.

##### Repair options

The [Repair and Start](../desktop/src/views/containers/row-below.tsx) button tries to start the container after a successful repair. The command and API below only repair the data. Start the container separately with `docker start CONTAINER` or `POST /containers/CONTAINER/start` after checking the repair report.

| Damaged resource | Recovery | What remains |
|---|---|---|
| Volume | Choose **Repair and Start**, or run `docker volume create --opt rescue=NAME NAME` to repair in place. Using a different destination name creates a separate recovered volume. | In-place repair saves the damaged original as `NAME-damaged`, adding a number if needed. A separate recovery leaves the original under its existing name. |
| Container's writable layer | Choose **Repair and Start**, or send `POST /cauldron/v1/containers/NAME/repair` for the stopped container. | No copy of the damaged layer remains. Its image and volumes are unaffected. |
| An image store is too short | Cauldron rebuilds the index and downloads truncated layers at startup or before use, including layers shared with locally built images. If the registry requires sign-in, run `docker pull`. | A layer unavailable from any registry stays damaged. Files in other layers and the container's writable files remain available. |
| The engine's list of containers and volumes | Cauldron rediscovers volumes from their stores and associates them with the environment whose containers use them. | A container with a damaged entry disappears from the list. `docker compose up` can recreate it, but changes in its writable layer are lost. |

**What repair can miss.** File contents have no checksums. The checks can detect missing bytes in an image layer, but a changed bit can go unnoticed. Damage in the last minute of writes can look like an interrupted write after a power failure.

`images/crates/wci-files/src/stored/rescue.rs` does the repair, and `walk.rs` looks for records behind damage. `images/crates/wci-images/tests/rescue.rs` damages volumes and containers in thousands of ways, and also makes sure that files that are fine are never called damaged. `tests/story/damage.ts` does all of it in the page.

#### Disk usage and limits

Cauldron reports how much more data it expects containers to be able to write. By default, the disk worker adds the space it can obtain from the browser to the space already in use. You can also set a [disk limit](using/settings.md#limiting-resources). If the browser offers less than the remaining allowance, `df` and the [API's `free` field](docker-api.md#disk-capacity-and-limits) report the smaller amount.

The browser can grant space even when the physical disk is nearly full. This is why a write can fail after `df` showed free space.

##### When space runs low

The editor warns when free space falls below 5% of the disk or 2 GB, whichever is larger. For disks smaller than 8 GB, the threshold is a quarter of the disk. The status bar shows the remaining space. **Free Space** opens [Space](using/saving.md#checking-free-space). Review the selected items before removing anything. See [warning thresholds](../extension/container-tools/src/room-words.ts) and [status bar updates](../extension/container-tools/src/room.ts).

The runtime frees space for current writes in two stages.

- **Below 1 GB free**, Cauldron deletes [cached translations](#persistent-translation-cache) and stops saving new ones until space is available. Running programs can continue using the code they already loaded.
- **Below 500 MB free**, a write may need to keep the previous contents of a block for a runtime [moment](saving.md#disk). When that happens, [the disk history code](../machine/src/store-history.ts) discards the history for all moments so the write can proceed. Those snapshots can no longer be restored. This rule concerns runtime moments. [Suspend checkpoints](saving.md#suspend-and-resume) use a separate mechanism.

When the disk reaches its limit, a write that needs more space can fail with `ENOSPC`. What happens to the original file depends on how the program writes it. [`Machine.writeFile`](#file-storage-and-write-durability) stages a replacement and preserves the original if staging fails. Ordinary writes can leave partial data. For example, shell redirection with `>` can truncate a file before the first write fails.

##### What counts toward the limit

- **Open containers and volumes.** The kernel counts blocks in use. Deleting a file frees its blocks in the budget immediately. A shared `Budget` in `images/crates/wci-files/src/budget.rs` reserves blocks before returning from `write`. Small writes count as soon as they enter the journal.
- **Closed containers and volumes.** Store files can contain free space. The disk worker records actual usage in `used.json` across visits. If a file's length no longer matches that record, for example after an interrupted shutdown, the worker counts its full length until the store reopens.
- **Images, build steps and moments.** The disk worker counts file lengths (`#share` in `machine/src/disk-worker.ts`). A moment can retain data that a program has since deleted.
- **Pulls and builds.** These bypass the kernel and reserve space through `machine/src/shared-room.ts`. The disk worker reconciles both budgets on each write. A pull may briefly miss a program's in-memory writes, so simultaneous writes can slightly exceed the limit.

For usage by item, `stored()` reports container and volume usage and image and layer lengths. The `used` total includes the engine's own files. Like Docker, `size` and `volumeSize` count only file contents.

##### How the disk worker measures free space

Browser estimates can be stale or misleading. In tests, Chrome reported a quota 10.7 GB above current use. Brave reported 2.1 GB even with 3.5 GB in use. Both initially reported zero usage until the first write. In another measurement, the browser counted 2.01 GB of files as 2.22 GB even after a reload.

The disk worker counts the files itself. To measure how much space the browser will grant, it briefly grows a probe file and leaves room for concurrent writes. Later measurements only check that 4 GiB more is available and derive the rest from the first one. When less is left, the worker measures everything again. If other programs free space on the disk, Cauldron notices after a restart or when its own space runs low. Opening the storage folder deletes a probe file left by an interrupted visit. While a client follows `live`, the worker repeats the probe every ten seconds. Both `LivePicture.space` and `df` use the result. Private windows are subject to the space the browser grants them.

- Space measurement runs outside the disk worker's queue. Scanning all files can take seconds on a busy disk or with many files, blocking container creation and removal if queued. Only the results enter the queue. One scan runs at a time, and requests during it share the next scan. The kernel counts changes between scans. See `tests/story/waiting.ts`.
- The disk worker handles queued operations in order. After 3 s, `LivePicture.waitsFor` reports what the disk is doing. The row of a container being removed shows it, and `docker` writes it to standard error while waiting. See `tests/story/busy-disk.ts`.

##### When the physical disk fills up

On macOS, Chrome can allow a site to reserve 60% of the entire disk even when other applications have used most of it. Extending a file can succeed because the operating system allocates space only when the browser writes data. A page can't reliably detect this in advance.

The disk worker keeps a 64 MiB file called `reserve` with real data in it. When the first write fails for lack of space, the worker deletes that file to make room for writes the kernel has already accepted. It prevents further growth, returns `ENOSPC` for new allocations and reports a full disk through `isDiskFull` until it can recreate the reserve. If pending writes exceed the reserve, `fsync` can still fail.

- `fsync` retries before reporting `ENOSPC`. Postgres can stop on a flush error. On a Mac, a flush can fail with tens of MB still free and succeed a fraction of a second later. The data remains available to flush. Unless the disk is known to be full, the disk worker retries for up to a second. Then only the caller waits, retrying up to 100 times at 200 ms intervals. The browser reports only `flush failed`, so disk faults can also appear as `ENOSPC`.

If the browser can't update its list of sites every 30 seconds, opening the storage folder can fail with `InvalidStateError`. Already open files remain usable. In tests, files in persistent storage reappeared once space returned. Brave and sometimes Chrome deleted files in nonpersistent storage. The disk worker keeps stores open until the folder returns, which delays the release of space to the browser. See `tests/story/full-disk.ts --long`.

##### Reclaiming space and changing limits

Deleting data frees space inside Cauldron before it frees space in the browser. With at least 32 MiB to reclaim, the disk worker shortens store files at the next sync. It can only truncate a file from the end, so it moves up to 8 MiB of data per sync into earlier gaps and saves each copy before updating the index. Chrome counts the original size until the file closes. The worker therefore reopens the store (`renew` in `machine/src/stores.ts`).

- A limit stays across restarts. `disk.json` records a chosen size with `configured: true`. Clearing it removes just this file. Without `configured: true`, [`readSize`](../machine/src/disk-size.ts) treats a size of 60 GB or a limit raised from 60 GB as automatic, even if someone chose 60 GB explicitly. Other valid sizes stay in force.
- Setting a limit needs a fresh measurement. If measuring fails after a change, the new limit stays in force with no reported free space. The worker checks again for deleted files. If that check fails too, the kernel reserves the full limit until the next successful measurement.
- Limits stay outside moments. When restoring a [moment](saving.md#moments) or resuming a [checkpoint](saving.md#suspend-and-resume), the runtime waits for the disk worker to install the current budget before letting guest workers run. If measurement fails after restoring a moment, the disk worker logs the error and allows no growth until it can measure again.

The browser tests `tests/story/disk-size.ts` and `tests/story/room.ts` cover these limits. On macOS, `tests/story/full-disk.ts` also tests a small disk that another program fills.

#### Engine access to container and volume files

The editor can open a file from a stopped container. The same is true for engine operations such as `docker cp`, `export`, `diff`, `commit` and Dockerfile `COPY`. None of them needs a process running inside the container. The kernel thread starts a files worker on first use so slow disk operations can run independently.

To read a container, the worker needs a view of its mount tree. This view includes the container's files, its volumes and the files the engine supplied at the last start. It excludes runtime mounts such as `/proc`, `/dev` and `tmpfs`. After a restart, `container-<id>.json` identifies the image and mounts needed to reconstruct the view. A client can also request a view of a single volume.

1. `Machine` requests a view from the kernel thread. The thread opens the stores in order to prevent deletion during setup. Requests waiting on the same files can share the startup work. This helps compilers and debuggers that request hundreds of files at once.
2. `Machine` communicates directly with the files worker. Archive data bypasses the kernel thread.
3. Each operation closes its view when it finishes. A stream keeps its view until the stream ends. Removing the container or volume closes its views and interrupts active archive transfers with an error.

The editor uses two additional operations to track file changes and protect mounted paths.

- **Watching folders.** For each watched view, `followers.rs` tracks directories where an entry was added, removed, moved or written. The files worker converts the directories to paths every 150 ms and sends [change notifications](docker-api.md#watching-files-for-changes). Writes through a memory mapping aren't reported. Without watchers, a write needs only a counter check. Changing a container's mounts interrupts watchers so they can rescan the tree.
- **Editing paths.** `editFiles` checks a view's mounts without traversing directory contents or following a final link. It identifies names containing a mount. If the paths are clear, it can remove an entry, move it to an unused name or exchange two names. Each check and its action share a view. A later step opens a fresh view and checks again.

The kernel implementation is in `kernel/babayaga/src/file_service`. It uses `images/crates/wci-tar` for archives. The runtime code is in `machine/src/file-service.ts` on the kernel thread and `machine/src/files-worker.ts` on the worker.

#### Disk store layout

A store is one file on disk. All the stores for a runtime instance share one directory in OPFS in the browser, or an ordinary directory under Node.js. The file name identifies the store.

| Name | Written by | Contents |
|---|---|---|
| `image-<id>.index` | Image store | All files of an image: the bytes for `Tree::open` in `wci-files` |
| `layer-<digest>.tar` | Image store | A layer's tar archive, not compressed. `<digest>` is its `diff_id` |
| `image-<id>.json` | Image store | The image's config file, with exactly the bytes that belong to the ID |
| `layer-<digest>.index` | Image store | The files of one layer. Only the image store reads it |
| `images-0`, `images-1` | Image store | Its list of images and layers, in two versions |
| `container-<id>.index`, `.data` | Disk worker | What a container changed: the two `Stores` of `StoredFiles` |
| `container-<id>.json` | Disk worker | The container's `image` and `mounts`, as in `ContainerSpec` |
| `container-<id>.removed` | Disk worker | One byte while a removed container's files wait for another container to close them. A new machine deletes the container's stores if this is there. An empty mark does not count |
| `volume-<name>.index`, `.data` | Disk worker | A volume, in the same format. If the name begins with a dot, it is Cauldron's own, and does not go back to earlier moments. `.host` contains the [host files](docker-api.md#host-files) |
| `disk.json`, `used.json` | Disk worker | [Optional disk limit](#disk-usage-and-limits) and usage in each container and volume |
| `copy-disk.json` | Disk worker | A new limit replaces `disk.json` only after a successful write and flush. A new machine deletes an unfinished copy |
| `moments.data`, `moments.plan`, `gone-<number>` | Disk worker | What was different at earlier moments, see [disk history](saving.md#disk). A new machine deletes them |
| `copy-<container or volume>.index` | Disk worker | The index of a copy that is not complete. A new machine deletes it |

`<id>` and `<digest>` are 64 hexadecimal digits, without `sha256:`. In the name of a volume, a capital letter becomes `+` and the small letter, because two names that only differ in this would be the same file on macOS and Windows: `volume-+my+data.index` belongs to `MyData`.

- To open a container's files, the kernel reads `image-<id>.index`, with the ID from `ContainerSpec.image`. `Tree::layers` then names the layers whose `.tar` is needed.
- Stores of images never change. The image store writes them itself, with workers of its own, before anybody else knows their names. So the disk worker only has to open them for reading, and moments do not contain them.
- An image is only removed when no container uses it. Whoever has its stores open closes them when the last container that uses the image is gone, because a browser does not delete a file that is open.
- When the image store opens, it deletes every `layer-` and `image-` store that is not in its list. It never touches other stores.
- If a newer Cauldron has written the list, the image store does not open, and changes nothing. If both versions of the list are damaged, it makes a new one from the configs of the images. They have no names then, but containers still find them.
- Without its `.index`, a `.data` store of a container or volume means nothing. So the index is the first one to be deleted, and the last one to get its name when files are copied. When the disk worker starts, it deletes what has no index. Otherwise, somebody who closes the tab in the middle of `docker volume rm` could never use this name again.
- A removed container can still have an open file in another container. While that lasts, the disk worker writes a one-byte `container-<id>.removed` mark and leaves `.index` and `.data` open until the kernel closes both and asks to delete them; if the tab closes first, the next start deletes all four files, `.removed` last.
- Cauldron limits each store in a private window to 1 GB. Chromium keeps private files in the browser process. Growing one file beyond 1 GB ended the whole browser in Chrome and Brave 159 on macOS. Splitting stores into smaller files would avoid this limit (#197).
  - `machine/src/images/files-in-memory.ts` writes a small file. Only a changed timestamp, an unreadable previous `File` and a measurable flush together indicate `disk`. Otherwise a larger store gets `ENOSPC`, and the machine skips both the file growth probe for free space and the reserve. [`GET /cauldron/v1/machine`](docker-api.md#runtime-statistics) returns `space: null` before the first measurement. Each measured `space` object includes `place`. If the signs disagree, `space.place` is `unsure` and the page warns. The [client](docker-api.md#disk-capacity-and-limits) accepts missing fields for compatibility with older responses. Only macOS was tested. Late timestamps on Windows or Linux could limit ordinary windows too. The page asks for reports of this. See `tests/story/private.ts`.
- The browser can delete all stores of an open page while containers run. Persistent storage (`navigator.storage.persist()`) prevents eviction. Chrome checks 5 minutes after startup and every 30 minutes thereafter. Below 2 GB free (10 % on disks below 20 GB), it evicts the least recently used sites until enough space is free. It skips eviction if all sites together occupy less than half the shortfall, so small tests can miss it. See Chromium's `quota_temporary_storage_evictor.cc` and `tests/story/low-disk.ts`. The threshold was tested in Chrome 159 on a 6 GB disk.
  - Chrome and Brave grant persistence without prompting for bookmarked pages or pages allowed to show notifications. They notice new bookmarks on the next request. `editor/web/keep-data.ts` repeats the request until granted. The grant survives restarts. Other pages that start a machine must request persistence too. Extensions need `unlimitedStorage` to prevent eviction.
  - Outside private windows, the status bar suggests a bookmark when `space.isKept` is false and usage exceeds 250 MB. `navigator.storage.estimate()` cannot show how full the disk is. Only a page served locally checks for low space, at most once a minute (`server/free-space.ts`). A remote server may use another disk. Below 1.5 times Chrome's threshold the bookmark turns yellow and the page warns once (`isDeletionNear` in `extension/container-tools/src/room-words.ts`). Use [Backup and restore](saving.md#backup-and-restore) for a separate copy.

#### Recovering files while the page is still open

**Keep the affected tab open.** If the browser clears storage while containers are running, the runtime may still have open handles to files that have disappeared from disk. Closing the tab loses that chance to recover them. See [file recovery](troubleshooting.md#browser-storage-was-cleared).

- **Detection.** Reads, writes and even flushes can succeed through an open handle after deletion. `machine/src/deleted-files.ts` checks for the directory every second. If it disappears, `space.deletion` signals the loss, `fsync` returns `EIO` and stores stay open even when containers exit.
- **When to recover.** Browser eviction normally leaves `localStorage` intact. If it's still present, `extension/container-tools/src/room.ts` saves the remaining files immediately and reports what survived. If it's missing too, the user may have cleared data intentionally. The editor asks before recovering.
- **What survives.** `saveAgain` pauses the kernel while it recreates open files with their original names. `core/web/worker.ts` restores the engine's list, images for those containers, bundled images and the key for saved logins. Image indexes rebuild from their layers. With insufficient space the runtime leaves the open state intact so you can retry.
- **What needs a backup.** Open handles can't recover unmounted volumes, files of stopped containers, unrelated images or VS Code state. At the next start, `wasDeleted` in `editor/web/keep-data.ts` detects the missing folder and offers to restore a backup.

**Why the runtime creates placeholder files.** In Chrome and Brave 159, closing a handle after its file disappears can leave the name locked until all browser windows close. Chromium's `CleanupAccessHandleCapacityAllocationImpl` waits for a file length it can't obtain. Cauldron creates empty files under the open names and a `deleted` marker. The next startup removes the placeholders before opening stores. If you close the page before detection, you may need to quit the browser to release the lock. See `tests/story/deleted.ts`.

#### Image storage and registry access

The bundled terminal image comes with Cauldron. For an external image, the engine needs a route to the registry. The extension can connect directly, a full local build can use its server, and the hosted site can use [cauldron-bridge](networking.md#cauldron-bridge).

The runtime supplies registry access and storage through `ImageStoreHost` in `machine/src/images.ts`. This example configures the local server's proxy and a way to reach registries running in Cauldron itself.

```ts
const store = await openImageStore({ folder, registries: { proxy: '/registry/' }, published: (port) => machine.connectToPort(port) });
```

- `folder` is the one with the machine's stores. Only one image store can have it open.
- It works on any thread, also in Node. Downloading, unpacking and checking happen in workers that it starts itself. They end when there was nothing to do for 10 seconds.
- **Registry access.** The browser extension and tools running under Node.js can contact registries directly. For registries that restrict reads from web pages, the full local build puts `proxy` before `HOST/v2/…`. The default is `/registry/`, handled by `server/`. For pulls, `mirrors` can supply an address to try first, such as `{ 'docker.io': 'http://127.0.0.1:5001' }`.
- The [Pages build](../tools/pages/README.md) marks the missing server proxy with `cauldron-static:/registry/`. For external registries the image store checks for a live bridge connection. Cauldron's bridge client handles TLS and verifies the registry certificate. Without the bridge, bundled images and registries published by containers still work.
- A page needs `images.js`, `images/worker.js` and `images.wasm` from `machine/dist`. The wasm module comes from `images/crates/web`.
- **Image recovery.** On a normal pull, the store checks and unpacks layers as it downloads them. A [compact backup](saving.md#backup-and-restore) can restore an image's metadata before all its layers are present. The store starts fetching omitted layers by digest on startup and retries when the bridge connects. Starting a container that needs a missing layer waits for recovery.
- Layers without an image stay for a day, so that the next attempt can use what an interrupted pull has left. Without any room on the disk, they go at once.
- Images that come from elsewhere, as in `docker load`, `import`, `commit` and `build`, take three calls: `addLayer` with an archive of the files, `addImage` with the config, and `tag`. A layer waits for its image until the store closes.
- Images that come with the page are in the option `own`, by their full names. A pull takes them from the page, and never asks a registry for them. The engine does that for the [terminal](../cli/terminal) whenever it starts.
- **Inspecting an image.** `look` fetches the small configuration and estimates the download size without saving an image. The editor uses this to show ports before startup and check Dockerfiles during editing. The store caches the manifest for ten minutes so a following pull can reuse it.
- **Pushing.** `push` uploads missing layers. The store remembers the available formats and repositories for each layer. If a registry has no copy and cannot reuse another repository's copy, the store compresses the layer again.
- **Signing in.** `docker login` calls `checkLogin` before storing a password. A registry can return `identityToken` to replace it. The login passed to `pull` or `push` spells that field `identitytoken`. A `denied` result means the registry rejected the login or requires credentials to reveal the image. The engine checks for saved credentials and retries. A pull checks registry access even for an image cached by digest.
- **Searching.** `search` requests `HOST/v1/search` without a login. Few registries implement this endpoint. Docker Hub serves it at `index.docker.io`.
- **Mirrors.** `push`, `checkLogin` and `search` use the registry itself. A mirror might accept arbitrary credentials and can only answer for images it has cached. The local server's registry proxy can relay these requests.

### Gossamer virtual network

[Gossamer](how-it-works/network.md#gossamer) connects containers inside Cauldron. A connection to an outside server can leave through [cauldron-bridge](networking.md#cauldron-bridge) on your computer. For supported web requests, [Scry](networking.md#scry) can use the browser instead. The runtime chooses the [route](networking.md#connection-routing) and manages published ports.

- For two programs on the same Cauldron network, the kernel passes data through a pair of buffers without constructing packets.
- A container has a loopback address and one address in each of its networks. The kernel knows which address belongs to which container in which network.
- With `--network container:NAME`, several containers share a network stack. The kernel keeps the addresses, ports and sockets together in a `Stack` (`gossamer/stack.rs`), much like a Linux network namespace. Each container points to its stack. If the container that owns the addresses stops, the others keep loopback, as in Docker. Cauldron also restores the shared addresses when the owner restarts.
- The kernel sends DNS requests for `127.0.0.11:53` to the runtime, which maintains the list of service names.
- For external connections and published ports, the runtime takes one end of the socket. It can also serve a Unix socket such as `/var/run/docker.sock`. See `machine/src/gossamer.ts` and the [kernel interface](#gossamer-host-interface).

- The kernel counts traffic on each connection and each container network for [live process and network statistics](#live-process-and-network-statistics).
- A server in Cauldron can bind its port again immediately after closing a connection. Linux normally keeps the endpoint that closed first for a minute, during which `bind` can fail without `SO_REUSEADDR`.

The kernel uses the destination address to decide where to deliver traffic.

| Address | Goes to |
|---|---|
| Loopback, `0.0.0.0`, `::` and the container's own addresses | The container itself. In a container that somebody works in, `127.0.0.1` and `::1` go to JavaScript for [`localhost` port forwarding](networking.md#ports) if nobody listens there |
| `127.0.0.11`, port 53 | JavaScript, as a name lookup |
| In one of its networks | The container with this address. Without one, TCP fails with `EHOSTUNREACH`, and a packet is lost |
| Broadcast | Every socket in the network with this port |
| Multicast | The same, in containers where a socket has joined the group |
| The gateway, and everything else | JavaScript. Without a gateway, `ENETUNREACH` |

For traffic that needs the runtime, `machine/src/network.ts` coordinates these modules on the kernel thread.

| File | |
|---|---|
| `outside.ts` | `Gateway` handles [connection routing](networking.md#connection-routing) |
| `open-ports.ts` | Tracks [ports into containers](networking.md#ports), including published ports, all listening ports in a container opened for development and individual ports opened on request |
| `dns.ts` | The name server |
| `way-out.ts` | Defines how to reach external networks. `way-out-bridge.ts` connects to cauldron-bridge. In tests and tools running under Node.js, `way-out-node.ts` uses the computer's sockets directly. |
| `previews.ts` | Sends the requests of [previews](../preview/README.md) to published ports |
| `tool-settings.ts` | The environment variables that lead git, npm and pip to Scry. They are added when a program starts |

`download.ts` fetches files for `ADD https://…` in Dockerfiles. No container has a part in that, so it checks the addresses itself.

The editor controls the network through the following `Machine` options and callbacks.

- `useBridge(address)` turns cauldron-bridge on, and `useBridge(null)` off. Containers do not have to start again, because the gateway looks for the way out anew for each connection. `onBridge` says whether the bridge answers, and if not, why.
- `asksForPorts` in an environment container's `ContainerSpec` tells the runtime to check access before connecting to a port published by another container. It calls `POST /cauldron/v1/access/port` as the machine's own client (`to: 'signIn'`). The engine may need to wait for the user to approve. If the program disconnects, the runtime cancels the request. Without approval, the connection fails with `ECONNREFUSED`.
- `onRefused` reports each failure to publish a port. For repeated requests from a program to the same address, the same refusal comes once a minute at most.
- `onOpenPorts` gives the TCP ports that lead into containers, then a separate list of current TCP and UDP publication failures. `servePreview` takes the channel of a preview. `PreviewHost` in `preview/host.ts` uses only the TCP list.
- `Gateway.names` has to be saved with a machine. Without cauldron-bridge, a program gets a placeholder as the address of a name, and only this list says which name that was.

### Live process and network statistics

`machine/src/live.ts` reports on all containers. It provides `processes(container)` for `docker top`, `usage(container)` for `docker stats` and `live(after)` for [runtime statistics](docker-api.md#runtime-statistics). The kernel supplies these numbers through its [process and usage exports](#process-and-usage-exports).

- All processes of a list are from the same moment, and the events that come with it end at exactly that moment. So every process that is new in a list has its `fork` in the events, and every one that has ended since the list before has its `exit` there.
- Events and ended connections cost nothing while nobody looks. The first call of `live` makes the kernel take note. 15 seconds after the last one, it stops. What was noted has a number, so several readers do not disturb each other, and each one asks for what came after the last number that it has seen.
- Nothing gets lost quietly. One answer has at most the latest 1,000 events and the latest 1,000 ended connections. The kernel keeps 1 MB of events, which is more than 10,000. `missed` says how many a reader did not get.
- Commands come from the stack of the program, by the rules of Linux: a program can write a title over its arguments. nginx and PostgreSQL do that, and `ps` shows it.
- A port belongs to the process with the lowest number that has the socket open. For a server with workers, that is the main process. The connections say which worker has accepted them.
- What carries a connection to the outside or from there is something that only the `Gateway` knows. It says so when it takes a connection, and when it opens one. The kernel keeps it with the connection.

## Kernel host interface

The kernel delegates browser operations to the runtime. [JavaScript on the kernel thread](../machine/src/kernel-thread.ts) reads pending work from the kernel and acts on it. Ordinary system calls run on program workers.

- The module is `kernel/build/babayaga.wasm`, built by `kernel/build-kernel.sh`. All exports in this section begin with `host.`.
- Numbers have 32 bits, unless it says otherwise. A result below 0 is minus a Linux error number.
- An address here means one in the kernel's memory. `host.allocate(size)` returns room for texts and structures, or 0, and `host.release(address, size)` takes it back. A text is an address and a length, in UTF-8. A list of texts is a list of such pairs.

### Kernel instances and imports

The kernel thread has one instance, with the kernel's memory in place of a program's. It keeps the stack that the linker set up. A worker has an instance for the memory of the process that it works for.

| Import | |
|---|---|
| `env.memory` | The kernel's memory. 64 pages at first, 65,536 at most |
| `program.memory` | The process's memory. 2,048 pages at first for an emulated program, or as much as its emulator needs, and at most 49,152, or 65,535 with [memory behind the shared window](#memory-behind-the-shared-window) |
| `shared.memory` | The shared memory of the process's container. 1 page at first, 16,384 at most. The kernel thread passes an empty one |
| `host.now(clock) -> f64` | Milliseconds. Clock 0 is the date, since 1970. Whole milliseconds are enough, but it has to be right after the computer was asleep, so use `Date.now()`. Clock 1 goes on evenly, from any moment that is the same in all workers |
| `host.random(address, length)` | Fills in random bytes |
| `host.panic(address, length)` | The kernel broke, and nothing can go on. The text says why |
| `host.run_handler(...)` | Runs a signal handler of a wasm program, on top of the kernel's stack. If the handler jumps out, JavaScript puts the stack back to where it was when the program called the kernel. Emulated programs never need it |
| `host.disk(what, store, position f64, address, length) -> f64` | Only called on the disk worker. See [Disk worker interface](#disk-worker-interface) |
| `host.set_flag(container, slot, value)` | Only called on the kernel thread. Stores the value at `slot * 64` in the shared memory of this container, with `Atomics.store` |
| `host.save_memory()` | Only called on workers with an emulated program, after `save_memories`. Copies the ranges of the process's memory that are in use |

All memories are created with `shared: true`.

### Kernel doorbell notifications

A worker needs to wake the kernel thread when a program produces output or needs help from the browser. The doorbell is a shared memory location used for that notification. Several events can accumulate before the kernel thread wakes up.

After `host.boot() -> 0` initializes the kernel, the thread repeats three steps.

1. Read and clear pending reasons with `host.answer()`.
2. Handle each notification whose bit is set in the value returned by `host.answer()`.
3. Wait with `Atomics.waitAsync` for the word at `host.doorbell()` to become nonzero, up to the timeout returned by `host.work()`.

| Reason | What to do |
|---|---|
| 1 `OUTPUT` | A program wrote something, or there is room for input again. Look at the open runs |
| 2 `WORKERS` | Call `host.next_stop` and `host.next_start` until they return 0 |
| 4 `ENDED` | A run or a container has ended. See `host.run_status` and `host.container_status` |
| 8 `NETWORK` | For the network's part |
| 16 `DISK` | Nothing yet. The disk worker waits for its own bell |
| 32 `PAUSED` | During a pause: a thread has come to rest or has ended. Ask `is_paused` whether it was the last one. See [Pause and resume calls](#pause-and-resume-calls) |
| 64 `TIME` | Nothing. `host.work` has another answer than before |
| 128 `MEMORY` | Somebody wants to know how much memory processes use. See [Memory accounting and limits](#memory-accounting-and-limits) |

`host.work() -> f64` does what is due by time, such as sending the signal of an alarm. Returns the milliseconds until it has to be called again, or infinity. Call it after every wait.

### Container and mount operations

To prepare a container, the runtime allocates a slot, mounts the root file system, adds volumes and devices, and applies the container's settings before starting a process.

| Export | Purpose |
|---|---|
| `create_container() -> number` | An empty container. Numbers go from 1 to 64 |
| `set_names(container, text, host length, domain length)` | The host name, directly followed by the domain name |
| `mount_memory(container, path, length, permissions, owner, group, flags, size f64)` | A new file system in memory. The first mount is the container's `/`. The directory for all others has to exist. `flags` are 1 read-only, 2 `nosuid`, 4 `nodev` and 8 `noexec`. `size` is in bytes, and 0 means the default. Both can be left out |
| `mount_devices(container, shared size f64)` | `/proc`, `/dev` and `/sys` with everything in them. The three directories have to exist. The size is that of `/dev/shm`, and 0 means 64 MB |
| `set_setting(container, text, path length, value length)` | Changes a setting of the container in `/proc/sys`, for `docker run --sysctl`. The text is the path of its file, directly followed by the value |
| `protect(container)` | Makes parts of `/proc` and `/sys` read-only and hides others after mounting the container's files. The engine rejects [privileged mode](docker-api.md#creating-a-container) (`--privileged`). |
| `set_read_only(container, 0 or 1)` | Whether programs can change the container's own files, for `docker run --read-only`. The host always can |
| `set_limit(container, which, value f64)` | See below. Infinity means no limit. Also works while the container runs |
| `set_memory(megabytes)` | How much memory programs are told that there is, for the whole machine |
| `create_directory(container, path, length)` | Creates a directory, and those above it. One that exists stays as it is |
| `create_file(container, text, path length, target length, kind, permissions, owner, group, time f64) -> file` | Creates a file (kind 0), directory (1), symlink (2) or another name for the file at `target` (3), and the directories above it. For kind 0, returns a file for the next two |
| `append_file(file, address, length)` | |
| `finish_file(file, permissions, owner, group, time f64)` | Closes it |
| `open_file(container, path, length) -> file` | For reading. Also works while the container is stopped |
| `read_file(file, position, address, length) -> count` | |
| `identify_file(file, address)` | Writes the four numbers that identify the contents of a file |
| `close_file(file)` | |
| `container_status(container) -> status` | -1 while process 1 runs, or before it does. Then how it ended, as below |
| `remove_container(container)` | Frees everything. All processes must have ended, and all runs must be closed |

The numbers for `set_limit`, and what Docker's options become. `machine/src/limits.ts` does this.

| Number | File in `/sys/fs/cgroup` | Value |
|---|---|---|
| 0 | `memory.max` | `--memory`, in bytes |
| 1 | `memory.low` | `--memory-reservation`. Without it 0 |
| 2 | `memory.swap.max` | `--memory-swap` minus `--memory` |
| 3 | `cpu.max` | `--cpus`, in microseconds of every 100,000 |
| 4 | `cpu.weight` | `--cpu-shares` as a weight from 1 to 10,000. 1024 shares are 100, and the formula is the one of runc |
| 5 | `pids.max` | `--pids-limit` |
| 6 | `cpuset.cpus` | `--cpuset-cpus`, one bit for each processor. Without it 0 |

`memory.max` is checked periodically (and when a process grows its Wasm memory past the limit) against unreclaimable memory (`own` + `shared` + `tmpfs`/`/dev/shm`); a quick jump can go above the limit for a moment, and the browser's own memory for the program is not counted. Reclaimable disk file pages never trigger an OOM kill and are capped in `memory.current` and `docker stats` at what `memory.max` leaves free. Because each `fork` copies its parent's Wasm memory eagerly instead of copy-on-write, every process remembers its fork parent and the parent's `own` bytes at the moment of `fork` (or its own first count if unknown) until `execve`. Container `own` memory is summed bottom-up over the fork tree: each child adds only `max(0, own - inherited)`, and each parent (including ended ancestors while descendants live) contributes `max(own, max child min(own, inherited))`. This errs toward letting a program live if parent and child both dirty the same inherited pages without growing. Mapped `/dev/shm` files are reconciled with tmpfs mount usage via `max(in_memory, memory_files)` so they are counted once.

A status is what `wait` returns on Linux: the exit code times 256, or the number of the signal that ended the program.

When process 1 ends, the kernel kills all other processes of the container. `ENDED` rings when all of them are gone.

### Disk worker interface

The disk worker reads and writes the [stores](#disk-store-layout) behind container files and volumes. It runs its own instance of the kernel module with kernel memory in place of program memory.

| Export | For the kernel thread |
|---|---|
| `prepare_disk(size, unwritten, to)` | Prepares the page cache and the disk worker. `size` is that of the cache in bytes, and programs wait when `unwritten` bytes are not on the disk yet. Fills in four numbers: the worker's thread, the top of its stack, and the addresses of `messages` and `bell` |
| `expect_files()` | After the kernel's memory was replaced, and before any program runs. Whoever needs a volume that did not go back waits from now on, until `disk.open_again` has read it |
| `mount_files(container, files, text, path length, part length, origin length, flags)` | Mounts files that the disk worker has opened. The first mount of a container is its `/`. If the place is missing, it is created. `part` is a directory or file inside, or empty for everything. `origin` is where Docker would have them, such as `/var/lib/docker/volumes/data/_data`: some programs read that in `/proc/self/mountinfo`. `flags` are those of `mount_memory`, and 16 for owners that depend on who looks. A part that is a file is mounted by its name, and with 32 there does not have to be one yet: see [file mounts](file-systems.md#mounts) |
| `release_files(files)` | From now on, they stay open only as long as they are mounted |
| `find_files(container, path, length, to)` | Which files a directory of the container belongs to. Fills in the node (u64) and the number of the files. `EXDEV` if they are not on the disk |
| `find_part(files, path, length, to)` | The same for a directory in files that are not mounted |
| `mount_file(container, text, path length, origin length, content length)` | Mounts one small file that is only in memory, such as `/etc/hosts`. `origin` is as for `mount_files` |
| `unmount(container, path, length)` | What is mounted at a place, also while programs run. Files that are open there stay usable. EINVAL if nothing is mounted there, and EBUSY if something else is mounted inside |
| `unmount_all(container)` | Everything except `/` |
| `prepare_layer(container)` | Creates what Docker adds to every container |
| `drop_clean_pages()` | Empties the page cache, except for what is not on the disk yet |
| `count_disk(to)` | Ten u64: reads, bytes read, writes, bytes written, flushes, hits, misses, bytes in use, bytes not written yet, and how often somebody waited for the disk other than for a page |

The following exports begin with `disk.`, and only the disk worker calls them, after `host.attach(thread, 0, stack)`. All of them return minus an error. If it is `EAGAIN` (11), the kernel has asked with `Prepare` for stores that the host has to open first. Then the call has to be made again.

| Export | |
|---|---|
| `open_container(ids, id length, image length, in memory) -> files` | The files of a container on top of its image. The text is both IDs without `sha256:` |
| `open_volume(name, length, stays) -> files` | If it `stays`, it does not go back with the machine |
| `open_image(id, length) -> files` | An image, to mount it in containers that were made from another one. All of them share it, so it has to be mounted read-only |
| `fill(to, to node u64, from, from node u64) -> 0 or 1` | Copies one directory to another, if that is empty |
| `forget(name, length, defer) -> 0 or 1` | Releases the stores named `container-…` or `volume-…` for deletion. Returns 0 if released or already closed. In-use stores give `EBUSY` unless `defer` is set. In that case it returns 1 and requests host deletion when the last user releases the files. |
| `write_out()` | Returns when everything that was written before is with the browser. An error can come from any file system |
| `sync()` | Flushes all open file systems. Check for errors and the [power-loss limits](#file-storage-and-write-durability). |
| `sync_staying()` | The same for volumes that stay, right before the machine goes back |
| `open_again()` | Opens all stores again, after the machine was loaded or set back. Reads volumes again that stayed |
| `work() -> f64` | Works until there is nothing left to do. Returns the milliseconds until there is more, or infinity |
| `serve(received)` | Works and sleeps until the number at `messages` is not `received` any more |

To send the worker a message, the kernel thread adds 1 to `messages`, posts it, adds 1 to `bell`, and wakes whoever waits for `bell`. In another order, the worker could have the message before it is counted, and wait for one more. A worker that sleeps inside the kernel would not see the message otherwise.

`host.disk` returns a number of bytes, or minus an error:

| `what` | |
|---|---|
| 0 `Prepare` | The kernel wants to open the store with this name, and `position` is 0 for reading or 1 for changing. `-EAGAIN` if the host needs time for that |
| 1 `Open` | Gives it the number `store`, and returns its size |
| 2 `Read`, 3 `Write` | At this position, from or to this address |
| 4 `Resize` | `position` is the new size |
| 5 `Flush` | Returns when everything is safe |
| 6 `Close` | |
| 7 `Explain` | A text that says what is wrong with a store. The call that does this then fails |

### Files worker interface

The files worker serves requests such as copying files out of a stopped container. It can operate directly on a container or volume without starting a program in it.

`host.prepare_files(to)` returns the thread number and the top of its stack. Like the disk worker, the files worker has its own kernel instance. It calls `host.attach(thread, 0, stack)` and then uses only `files.` exports. The `files` argument is the handle from `disk.open_container` or `disk.open_volume`. Errors are negative numbers.

Path lookup stays within the selected file system. It follows intermediate symlinks and follows a final symlink only when the path ends in `/` or `/.`.

| Export | Purpose |
|---|---|
| `open(files) -> view` | A view with these files at the top |
| `mount(view, files, text, path length, part length, flags)` | Adds others. The flags are those of `mount_files` |
| `mount_file(view, text, path length, content length)` | Adds a read-only copy of a file supplied by the engine, such as `/etc/hosts`. Each view gets a fresh copy. Programs in the container can write to their own copy |
| `close(view)` | |
| `close_all()` | For a worker that starts, and after the machine was loaded or set back |
| `stat(view, path, length)`, `list(view, path, length)` | Describe a file, or everything in a directory |
| `changes(view)` | What is different from the image |
| `size(view) -> f64` | The bytes in files whose data is not from the image |
| `follow(view)` | From now on, the kernel notes in which directories of this view something changes |
| `changed(view) -> what` | Takes what was noted. 0: nothing. 1: `next` has the paths of the directories, each with its length (u32) in front and filled up to 4 bytes. 2: there were more than 100, so everything can be different |
| `read(view, text, path length, name length)` | Begins to pack a file or a directory. The text is the path, and the name that takes its place |
| `read_layer(view)` | Begins to pack what is different from the image, with whiteouts |
| `next(view, to, length) -> count` | Fetches the next piece of an answer or an archive. 0 is the end |
| `unpack(view, path, length, keepKind, rollback)` | Begins extracting a tar archive into a directory. `keepKind` prevents replacing a file with a directory or vice versa. With `rollback`, all entries must be new. On failure or cancellation it removes its own additions, preserving entries others added or modified. |
| `replace(view, path, length, owner, group)` | Begins to replace the contents of a file. The owner is for a new one |
| `take(view, from, length)`, `finish(view)` | The next piece for one of these two, and the end |
| `compare(view, other view, text, from length, to length, moving)` | 1 for the same file, 2 for a folder and something inside it, 3 for different names on one mount, otherwise 0. A move checks that the source can be removed. |
| `rename(view, text, from length, to length, how)`, `remove(view, path, length)` | Rename replaces (0), refuses an existing name (1) or exchanges two names (2). |
| `explain(view, to, length) -> length` | What the last error was about. If the text ends with a colon, the meaning of the number comes after it. If it is empty, the number says everything |

### Starting and controlling programs

A run is a program that the host started: the container's first process, or one from `docker exec`.

`start(options, size) -> run` starts one. The first run in a container is process 1. `size` is that of the structure, so that fields can be added.

```
RunOptions, 72 bytes
  0 container        4 flags
  8 args list       12 count         16 env list        20 count
 24 directory       28 length        32 uid             36 gid
 40 groups list     44 count         48 rows u16        50 columns u16
 52 limits list     56 count         60 last_pid       64 capabilities u64
```

- The program is the first argument. If it has no slash, the kernel looks for it in the `PATH` of the environment. Errors: 2 `ENOENT`, 13 `EACCES`.
- A file that the user may run, but that cannot run, is no error: a script without `#!`, a program for other processors, or an interpreter that is missing. As in Docker, the run then ends with exit code 255, and its output says why, for example `exec /start.sh: exec format error`.
- `directory` has to exist. An empty text means `/`. `groups` is a list of numbers. JavaScript looks up names in the container's `/etc/passwd` and `/etc/group`.
- `limits` are those of `setrlimit` that the program gets instead of the usual ones, for `docker run --ulimit`. Each entry has 24 bytes: Linux's number for it, 0, and the two limits as 64-bit numbers.
- `capabilities` has one bit for each of Linux's capabilities. No program in this run can get others. If the user is 0, the first program has all of them, and otherwise none.
- `last_pid` only counts for process 1: the next process or thread in the container gets the number after it, and with 0 it is 2. The engine gives another one at each start. When the browser ends the page, no program can take its lock file away, and with numbers that always begin at 2, the number in such a file soon belongs to somebody else, who seems to hold the lock.
- Flag 1 `TERMINAL`: the three standard files are a new terminal of that size, and the program controls it. Without the flag, they are three pipes.
- Flag 4 `INIT`, for `docker run --init`: signals reach process 1 like any other, also without a handler, and orphans that end disappear without a `wait`. Docker starts a program as process 1 for that, with the main program as its child. Here, the main program is still process 1.
- Flag 8 `NO_NEW_PRIVILEGES`: as after `prctl(PR_SET_NO_NEW_PRIVS)`, for `docker run --security-opt no-new-privileges`.
- Flag 2 `INPUT`: there will be input. Without it, and without a terminal, the program reads from `/dev/null`.

| Export | |
|---|---|
| `run_pid(run)` | |
| `run_status(run)` | -1 while it runs, then its status |
| `write_input(run, address, length) -> count` | Returns how much it took. `OUTPUT` rings when there is room for more |
| `end_input(run)` | |
| `read_output(run, stream, address, length) -> count` | Stream 1 or 2. A terminal only has 1. 0 means nothing at the moment. -1 means that nobody can write to it any more |
| `resize(run, rows, columns)` | |
| `signal(run, signal)` | Like `docker kill`. As on Linux, process 1 only gets signals that it has a handler for, except for `SIGKILL` and `SIGSTOP` from here, and with the flag `INIT` |
| `kill(container, pid, signal) -> 0 or 1` | The same for any process. Returns whether it exists |
| `close_run(run)` | The host needs it no longer. Closes the host's ends |

After a run ends, the machine keeps it until its output is read or the engine releases the handle. A child can keep a pipe open after the engine stops waiting for output. Releasing the handle closes the host's ends and leaves the exit code available.

### Worker assignment

The kernel says which threads need a worker, and the host decides which worker that is.

`next_start(to) -> 0 or 1` fills in a `Start` if a thread needs a worker. The thread waits until its worker calls `run`.

```
Start, 104 bytes
  0 kind             1 new program, 2 child of a fork, 3 thread, 4 saved thread
  4 thread           8 pass         12 stack            for `attach`
 16 process         20 memory       24 container
 28 pid             32 tid          36 cpu              for `forked` and `resume`
 40 parent          44 ranges       48 count            for a fork, see below
 52 machine         0 wasm, 183 arm64, 62 x86-64 (`e_machine`)
 56 file            for `read_file`, if the program is wasm
 60 slot            the number of the thread's slot. Its flag is at slot * 64
 64 programEnd      for a new program: where its last part ends, or 0 for wasm. One that can be moved counts from `0x0040_0000` on
 72 identity        four 64-bit numbers that identify the contents of the program file
```

- `memory` is a number for the process's memory. Kinds 1 and 2 begin a new one: the worker needs an empty memory, and all later threads with this number use it too. That is usually the process's own number. A memory is free again when no worker runs in it any more.
- Fork: the child's worker copies `count` ranges from the memory with the number `parent` to its own, at the same addresses. The list is at `ranges` in the parent's memory, as pairs of start and length. Then it calls `fork_copied(1)`, and the parent goes on. The child's memory reaches as far as the last range, and the emulator adds an empty one behind the last page that the program may use. So the child of a small program is small, also if a large one was in the parent's memory before `exec`: a Go program needs 1.5 GB of addresses, and one starts Postgres in Docker's image. In Chromium on Linux the [page limit](#webassembly-memory-limits) counts the full size of each memory. A program in wasm gets the size of its parent. If the browser gives no room for the copy, it calls `fork_copied(0)`: `fork` returns `ENOMEM` in the parent, and nobody hears of the child.
- If the host cannot start a worker, it calls `start_failed(thread, pass)`. A fork then fails in the parent, and a new program ends. `Containers.explain` adds the reason to its output.

A worker does this for each `Start`:

1. `attach(thread, pass, stack)`, in the instance for this memory. An instance can be attached again and again.
2. Choose the emulator for the [process memory layout](#process-memory-layout) and call `set_page_table(address)`. The child of a fork gets the one of its parent. For a wasm program, create the instance.
3. `run()`. From here on, the worker can be stopped at any moment.
4. For a fork, copy, then `fork_copied(1)`. This comes after `run()`, because the list of what to copy comes from the program, and can make it take forever. It also comes after the instance of a wasm program was created, because that writes the program's data.
5. `start()`, `resume(cpu)` or `forked(cpu)` of the emulator, or `_start` or `wosix_forked(cpu)` of a wasm program. If the program has a start function, that comes before `_start`, and not when the instance is created. This ends with an exception.
6. `stopped(signal) -> then`. The signal says what broke, if the exception came from the program. For an emulated program, call `trapped(signal)` of the emulator first, unless `is_inside() -> 1` says that the program ended in a call.

| Then | |
|---|---|
| 0 `FREE` | The thread has ended. The worker is free for something else |
| 1 `LEAVE` | Do nothing. The kernel has given up on this worker, and `next_stop` returns it |
| 2 `REPORT` | The kernel itself broke |
| 3 `PROGRAM` | `execve`: the process has a new program. `take_start(to)` fills in a `Start` with kind 1 for this worker, which has to clear the memory. Or `hand_over()` has `next_start` return it, for another worker |
| 4 `HELD` | The thread left because the machine goes back. The worker is free |

`next_stop() -> thread` returns the thread of a worker that has to be terminated, or 0. This happens when a program does not look at its flag. The slot gets a new pass, so the old worker cannot do any more harm.

### Process and usage exports

`machine/src/processes.ts` reads these structures. All times are nanoseconds since 1970.

| Export | |
|---|---|
| `processes(container, to, limit, news) -> count` | Lists the processes of a container, or of all with number 0. Returns how many there are, which can be more than `limit`. If all fit, `news` gets what has happened since the last call that had one. It can be 0 |
| `arguments(container, pid, to, limit) -> length` | The arguments of a process with a zero after each, or the title that it has given itself, as `ps` shows it. The length can be more than `limit` |
| `usage(container, to)` | What a container has used since it started, in 24 bytes: processor time in nanoseconds and memory in bytes as two u64, the number of processes, and the number of threads |
| `watch_processes(is on)` | While this is on, the kernel notes what happens to processes |

```
Process, 96 bytes
  0 created          i64. Never changes, so together with the pid, it never means another process
  8 processor time   i64, in nanoseconds, also of threads that have ended
 16 memory           u64, in bytes
 24 number          28 container       32 pid             36 pid of its parent, or 0 if the host started it
 40 memory           the number of the process whose memory it uses
 44 machine          as in `Start`
 48 state            the letter that `ps` shows: R, S, T or Z
 52 threads         56 user            60 terminal + 1, or 0
 64 length of the arguments            68 length of all texts
 72 name             16 bytes, as in `prctl(PR_SET_NAME)`
 88 address of the arguments            92 reserved

News, 24 bytes
  0 time             i64, when the list was true
  8 address         12 size            the events. They stay there until the next call
 16 missed           how many events the kernel had no room for
 20 reserved

Event, 48 bytes, and then the command. The next one begins at a multiple of 8
  0 time             i64
  8 container       12 pid
 16 what             1 created, 2 has a new program, 3 ended
 20 value            1: the pid of its parent, or 0 if the host started it. 3: the status, as from `wait`
 24 length of the command              28 reserved
 32 name             16 bytes, for 2
```

- The arguments of an emulated program are on its stack, where it can change them. The environment and the name of the file follow them. The address and both lengths are 0 while they are not there yet, and for wasm programs. Then use `arguments`.
- The command of an event is what the program was started with, with a zero between two arguments. It has at most 256 bytes.

### Memory accounting and limits

JavaScript counts the memory of processes on request, for example for `/proc/PID/status` or `docker stats`, and periodically while a machine limit is set.

- `host.set_machine_limits(cpus, megabytes)` accepts 1 to 4 CPUs and 1024 to 4096 MiB. It returns 0 on success, `-EINVAL` outside those ranges and `-EBUSY` if a lower limit would leave too little memory for existing use. A refusal leaves both settings unchanged.
- Before lowering the limit and while it is set, call `host.begin_machine_memory_refresh()`, count all processes and shared ranges, then call `host.refresh_machine_memory()`. New requests count against the latest measurement of private resident pages, anonymous shared memory and files in memory. Requests during a count stay charged through the following count.
- New writable private pages, shared memory and tmpfs growth can fail with `ENOMEM`. A release or a failed allocation may take until the next count to return its charge. A write to a page already mapped or a native wasm `memory.grow` can still put the machine over the limit. Further requests then fail, and existing processes keep their memory.
- After loading a moment, `host.restore_machine_limits(cpus, megabytes)` also accepts a limit below current use. With no settings, `host.clear_machine_limits()` restores the original machine with no aggregate budget. An explicit setting of 4 CPUs and 4096 MiB enforces both limits.

| Export | |
|---|---|
| `next_count() -> process` | A process whose memory somebody wants to know, or 0. Call this after `MEMORY` until it returns 0, and `counted` for each. It also has to be called once at the beginning: programs only wait for these numbers if somebody has asked for the work before |
| `counted(process, numbers)` | How much a process uses. Can also be called without being asked. See below |
| `shared_ranges(container, to, limit, kind) -> count` | Writes up to `limit` pairs of start and length in bytes. Returns the full count. Kind 0 covers anonymous shared memory and System V segments, 1 covers disk-backed files mapped with `MAP_SHARED`, and 2 covers `tmpfs` and `/dev/shm` files mapped with `MAP_SHARED`. Other kinds return `EINVAL`. |
| `counted_shared(container, bytes f64, files f64, memoryFiles f64) -> 0` | Reports resident bytes for kinds 0, 1 and 2 in order. See [`memory-counts.ts`](../machine/src/memory-counts.ts). |

`numbers` are eight u32, all in bytes:

| | |
|---|---|
| 0 `size` | All that the process has mapped, as `VmSize` in `/proc/PID/status` |
| 4 `resident` | What really takes up memory: pages that something was written to. `VmRSS` |
| 8 `files` | The part of `resident` that was read from files |
| 12 `shared` | The part of `resident` in the container's shared memory |
| 16 `code` | The program's code, as far as it is mapped |
| 20 `libraries` | The code of libraries |
| 24 `data` | All other memory that the process can write to, except for shared memory and stacks |
| 28 `stack` | The stack of the first thread |

A program that asks waits for at most a tenth of a second. Numbers that are younger than a fifth of a second count as new, and for `getrusage`, those of the last second. A program that asks about itself always gets new ones. Until a process has been counted for the first time, the kernel guesses from the size of its program file.

`machine/src/count-memory.ts` counts, and `memory-counts.ts` tells the kernel:

- Nobody has to wake up for it. The emulator's table of mappings is at a fixed place in the memory of each process, and ends at the first empty entry. Page 0 says at address 16 where the emulator begins, and at address 24 where the bits are for pages that may have been written.
- Looking costs memory. A browser gives RAM to a page as soon as somebody reads it (512 MB for 512 MB, on a Mac), and programs reserve much more than they use. So it only looks where those bits are set, begins at the top of a stack, and makes larger and larger steps where it only finds zeros. Pages far behind such a gap can be missing from the number. After about 5 ms of zeros, it counts every page with its bit set, because the kernel thread can do nothing else meanwhile.
- The lists ask all the time, so they get numbers of at most 2 s ago, of 10 ms of counting at once, the oldest first. What has not run since the last count is not counted again.
- What is not known: the largest memory of children that have ended (`RUSAGE_CHILDREN`, `wait4`) is 0.

### Pause and resume calls

To pause a container, the runtime asks its threads to stop at points where their state is saved in memory. It checks that they have all stopped before reading the state. Passing container number `0` applies the operation to all containers.

| Export | Purpose |
|---|---|
| `pause(container)` | All threads come to rest, with everything about them in memory. New programs do not start. Children of `fork`, new threads and saved ones still do, and then rest at once |
| `is_paused(container) -> 0 or 1` | Do all of them rest? `PAUSED` rings for each one that begins to. One that rests can be woken again, so this is only true until the kernel thread does something else |
| `go_on(container)` | |
| `list(what, to, limit) -> count` | Lists containers (0), processes (1), threads (2) or runs (3), as below. Returns how many there are, which can be more than `limit` |

```
Container, 16 bytes: number, state (1 created, 2 running, 3 ended), pid count, status
Process, 32 bytes:   number, container, pid, parent pid, memory, machine, state (1 running, 2 ending, 3 ended), threads
Thread, 32 bytes:    slot, process, tid, cpu, state (1 running, 2 waiting in a call, 3 held), reserved
Run, 16 bytes:       number, container, pid, status
```

### Memory snapshots for moments

`machine/src/moments.ts` uses these calls to save and restore [machine state](#saving-and-restoring-machine-state). They require a paused machine at rest.

| Export | |
|---|---|
| `save_memories() -> count` | Has one worker of each emulated process call `save_memory`. Returns how many there are. Call this before copying the kernel's memory |
| `wait_for_memories()` | Waits until they are done |
| `memory_parts(to, limit) -> count` | Lists the parts of the kernel's memory that are in use, as pairs of an address and a size. Returns how many there are, which can be more than `limit`. What is elsewhere does not matter |
| `leave_all()` | All threads leave wasm, and their workers get `HELD` |
| `last_pass() -> pass` | The highest pass that any worker has had |
| `restart(last pass)` | The first call after the kernel's memory was replaced. `next_start` returns every thread with kind 4, the pause is over, and the monotonic clock goes on where it was. The last pass is the one from before, so that no old worker can ever enter the kernel again. In a new machine, it is 0 |

### Gossamer host interface

These calls let the runtime deliver traffic to a container socket and read its replies. Only the kernel thread calls them. Other modules use `KernelGossamer` in `machine/src/kernel-gossamer.ts`. Each export name begins with `gossamer_`.

The runtime needs to know when a container wants a connection or has data ready. The kernel assigns a number to each endpoint that JavaScript handles, either one side of a connection or a listening Unix socket. It can reuse the number after `gossamer_close`.

A `NETWORK` notification tells the runtime to read pending events. Call `gossamer_next` until it returns 0. Each nonzero result tells you how to interpret the fields returned by `details()`.

| `next()` | Details | Meaning |
|---|---|---|
| 1 | number | The endpoint's state changed. Check `peek` and `room`. Ignore unknown numbers. |
| 2 | number, container, from, to | A program requested an external connection. Respond with `answer`. If event 1 arrives for this number first, the program abandoned the request. |
| 3 | number, listener, container, program | A program connected to `listener`. Only Unix sockets identify the program. |
| 4 | container, from, to, data, length | An outgoing UDP packet. |
| 5 | container, from, to, data, length | A ping reply ready for `deliver`. The `from` field identifies the original ping destination. |
| 6 | container | The set of open ports changed. |

`details()` returns a pointer to the event structure. Some functions also accept addresses from that structure. Packet data stays valid only until the next call to a function in this section.

```
Details, 68 bytes
  0 number           4 container     8 listener
 12 data            16 length
 20 pid             24 uid          28 gid          who connected to a Unix socket
 32 from             an IPv6 address of 16 bytes, and a u16 with the port. IPv4 is ::ffff:a.b.c.d
 50 to               the same
```

| Export | |
|---|---|
| `answer(number, error)` | The program's `connect` succeeds with 0, or fails. An error means that the program does not want it any more |
| `peek(number) -> 0 to 3` | 0 nothing yet, 1 data (see `data` and `length` in the details), 2 the program will not send any more, 3 the connection broke |
| `take(number, length)` | Removes data that `peek` has found |
| `room(number) -> bytes` | How much can be sent now. An error if nobody would get it |
| `packet(length) -> address` | Memory for the next `send` or `deliver`. 0 if there is none |
| `send(number)` | Sends the packet over the connection |
| `end(number)` | This side will not send any more |
| `close(number, abort)` | Forgets the end. With `abort` 1, or if there is data that nobody took, the program gets `ECONNRESET` |
| `connect(container, port, loopback) -> number` | Connects to a program that waits on this TCP port. `from` in the details says where the connection comes from, and `0.0.0.0` stands for the gateway. `number` is the port on the PC for a published port, and otherwise 0. Fills in `from` and `to`. With `loopback` 1, it also tries servers that only listen on 127.0.0.1 or ::1 |
| `deliver(container, is ping)` | Gives the packet to the UDP socket that belongs to `to` in the details, as if it came from `from`. `number` is the port on the PC as for `connect` |
| `fail(container, error)` | The UDP packet that a program sent from `from` to `to` did not arrive |
| `listen(container, path, length, permissions, owner, group) -> number` | Opens a Unix socket. Replaces an old one at the same path |
| `listen_on(container, port) -> number` | Waits on a TCP port of 127.0.0.1, which is then in `to`. 0 means any that is free. Not in `ports` |
| `remove_file(container, path, length)` | Deletes the file of a Unix socket |
| `join(container, network, address, prefix length, gateway, mac, mac)` | The network is any number that is the same for all of its containers. IPv4 addresses are numbers with the first byte on top, and a gateway of 0 means none. The MAC address comes as its first 2 and its last 4 bytes |
| `leave(container, network)` | Connections there break with `ETIMEDOUT` |
| `share(container, other)` | The container has the network of the other one from now on, whichever of them is removed first. With itself, it gets one of its own again. None of its programs may run |
| `ports(container, to, limit) -> count` | Lists the ports that programs of this container wait on: 28 bytes each, with the protocol (6 TCP, 17 UDP), the address, the port, and at 24 the lowest pid that has the socket open. Returns how many there are, which can be more than `limit`. Then nothing is filled in |
| `traffic(container, network) -> address` | What went through this network since the container started, as four u64: bytes and packets received, bytes and packets sent. Bytes include 66 for the headers of each TCP packet, 42 for UDP and 34 for a ping. A program's `send` counts as one packet for every 64 KB that it sends, and at least one |
| `share_loopback(container, is on)` | While this is on, a connection to `127.0.0.1` comes to JavaScript if nobody listens there in the container |
| `watch(is on)` | While this is on, the kernel notes what `connections` needs, which costs some time |
| `connections(to, limit) -> count` | Lists all connections, and all that have ended since the last call. If there are more than `limit`, that call does not count |
| `missed() -> count` | How many connections have ended since the last call that no list has. The kernel keeps up to 2,048 until somebody asks |
| `through(number, carrier)` | What carries this connection to the outside, or from there. The number only has a meaning for JavaScript: see `CARRIERS` in `connections.ts`. 0 is nothing |
| `packets_through(container, carrier)` | The same for UDP packets that a program sends from `from` to `to`, and their answers |
| `restored()` | After loading a saved machine: breaks everything that had JavaScript at the other end |

A connection in this list belongs to TCP, or it is a Unix socket with a name. For UDP, two addresses that send packets to each other count as one, until 30 seconds without a packet have passed. With more than 512 of them, the one ends that was not used for the longest time. A packet that could not go anywhere ends it too, with the error that the program gets. All times are nanoseconds since 1970.

```
Connection, 240 bytes
  0 id               u64, never used again       8 opened      16 closed, or 0
 24 bytes from the client to the server, u64    32 and back
 40 when the client sent something last, or 0   48 the server
 56 protocol         6 TCP, 17 UDP, 0 Unix      60 error, if it was refused
 64 published port, or 0                        68 length of the path
 72 container of the client, or 0               76 of the server
 80 pid of the client, or 0                     84 of the server. 0 until it calls `accept`
 88 address and port of the client             106 of the server
124 path of a Unix socket
232 what carries it, or 0                      236 reserved
```

An `id` is the time in microseconds since 1970 or one more than the last ID. Restoring a [moment](saving.md#moments) does not reuse these numbers.

## Saving and restoring machine state

A *moment* is a runtime snapshot used by `Machine.save()` and `Machine.restore()`. In the web app and extension, Cauldron's [container engine API](docker-api.md#saved-states-and-recovery) does not expose these snapshots. [Suspend and Resume](saving.md#suspend-and-resume) use durable checkpoints. A [downloaded backup](saving.md#backup-and-restore) keeps files separately from running programs.

Restoring a moment resumes emulated Linux programs and rolls back container files and ordinary volumes. [Cauldron Home and other internal volumes](saving.md#disk) keep their current contents. Native WebAssembly commands end, and connections to external services reset. See the full list of [restore limitations](saving.md#what-is-lost).

The snapshot includes kernel memory, each container's shared memory, the used ranges of process memory, disk history and the records the kernel thread keeps for each component. Restoration requires the same kernel and emulator build because kernel memory contains function addresses.

### Saving a moment

To save a moment, use `const { id } = await machine.save()`. Keep the ID for the restore call. [`Machine.save()`](../machine/src/moments.ts) pauses programs long enough to capture a consistent copy. Components follow the same [snapshot consistency rules](saving.md#rules-for-every-part).

1. The runtime calls `pause(0)`. Threads stop at their next check-in, with their state in memory. The kernel interrupts blocking calls. The disk worker keeps serving pending requests so threads waiting for disk access can reach a pause point.
2. Once all threads have paused and the worker pool is awake, `StoredFiles.beginMoment()` starts recording disk history if the runtime uses a disk. The disk and files workers stop accessing kernel memory during capture.
3. The kernel thread checks `is_paused(0)` again. In one uninterrupted operation it saves each component's state, calls `save_memories`, copies kernel and shared memory, and calls `wait_for_memories`. No thread can wake up between the check and the copy.
4. The runtime calls `goOn()` for the files and `go_on(0)` for the kernel. Once the workers deliver their saved copies, the runtime records the moment and returns an object containing its ID, timestamp, size and pause duration.

### Restoring a moment

To restore a moment in the same runtime, call `await machine.restore(id)`. The runtime handles the rest of the restore in three stages.

1. The runtime calls `pause(0)` and waits for threads to pause and workers to wake up. If the initial pause check times out after ten seconds or the required disk history is missing, the runtime resumes the current session and reports the error. Otherwise, the disk worker restores the saved stores if the moment includes them.
2. A thread can wake up during that work, so the runtime checks again that all threads are paused before calling `leave_all()`. A timeout here triggers `onPanic` because disk state may already have changed. If the check succeeds, the runtime waits for the workers to leave their current programs and loads the saved processes and memory into the worker pool.
3. The kernel thread restores kernel memory and shared memory, calls `restart` and restores each component's state. With a disk, it holds guest workers until `goOnAndReopen()` reopens the stores and applies the current [disk budget](#disk-usage-and-limits).

A failure after replacement begins can leave the runtime unusable.

### Handling state outside process memory

A client that keeps terminal output needs to rewind its own copy after a restore. `Output.at` counts the bytes written before the current chunk across standard output and standard error together. If you've stored 120 bytes and the next chunk starts at byte 80, discard the last 40 bytes before appending the chunk. The program won't replay the first 80 bytes.

- Each component that tracks containers or programs on the kernel thread implements `Part` in `containers.ts`. Its `save()` method must return a value that will remain unchanged until `restore(saved)` reads it.
- A `Gate` blocks creation, startup and removal during save and restore. Kernel thread methods pass through it unless they only wait for programs. Code that reads kernel memory across multiple steps must use the gate too, as `Translations` does.
- The worker pool identifies process memory by number and threads by slot. A process retains its memory number across `execve`. A restore reinstates the original numbers and slots.
- In tests, `MachineOptions.checkMoments` makes each worker compare its memory with the copy after capture and restoration. The test also overwrites kernel memory outside `memory_parts` to expose unintended dependencies.

## WebAssembly memory limits

The runtime accounts for two different limits. The first is the number of WebAssembly memories Chrome can allocate in one page (about 122 in tests). The second is the total address space they reserve. Both can prevent a process from starting. For limits configured in Cauldron, see [Memory accounting and limits](#memory-accounting-and-limits).

The kernel thread creates three kinds of memory, all with `shared: true`.

| Memory | How many | Holds |
|---|---|---|
| Kernel | 1 | All kernel state, files in memory, the page cache |
| Shared | 1 for each container | Check-in flags, and memory that several processes share |
| Process | 1 for each process | The program and its emulator |

The default pool budget is 112 memories (`maxMemories` in [`pool.ts`](../machine/src/pool.ts)), enough for about 110 programs in one container. Each running container counts as one additional memory. The `programs` field in [runtime statistics](docker-api.md#runtime-statistics) excludes idle memories kept for reuse.

A container needs two free memory slots to start, one for its shared memory and one for its main process. If they remain unavailable, startup fails and `docker run` reports the reason. Chrome may refuse a request earlier while it still holds memories from recently ended processes. The counts do not estimate browser RAM usage.

#### Total size on Linux and ChromeOS

Chromium counts the full size of a page's writable memories, including unused space. Exhausting that allowance can end the tab and all its containers. [`room.ts`](../machine/src/room.ts) models limits of 8 GB on systems with up to 16 GB of RAM, 16 GB with more than 16 GB and up to 32 GB, and 32 GB above that. It applies no such limit on Windows or macOS.

Chrome reports only a rough estimate of RAM. At startup the runtime tries to allocate an 8 GB buffer and, if that succeeds, a 16 GB buffer. It releases each buffer immediately. A request as large as the page limit fails because the page already uses some memory.

The pool leaves 3 GB or half the limit for Chrome, whichever is smaller. Observed browser usage varies from 2 GB on an empty page to over 4 GB with an editor and briefly as much as 7 GB. To accommodate those changes, the pool also checks how much Chrome can supply as programs grow.

- **Accounting.** The pool counts a released memory until no worker holds it and the browser frees it. Workers record pending growth before attempting it. `Room.measure` retries a measurement when the total changes. If one worker cancels exactly as much growth as another requests during a measurement, the total can be too low until the next measurement.
- **Growth.** All programs draw on the same allowance (`Room.allowed`). When a request exceeds it, the pool tests for space with a temporary buffer (`#askForRoom`). It normally tries 1 GB of growth with a 512 MB margin, then a quarter of that growth with the same margin. The sizes depend on the immediate request, remaining capacity and the engine reserve. Concurrent requests share any increase. If another program claims the space first, a worker can ask again.
- **Refusal.** If Chrome has no more room, programs keep their existing allocations. They can reuse released space immediately. The pool waits 30 s before probing again. Where possible it holds a 512 MB reserve from startup, which it releases on refusal to keep the engine responsive. The probe itself carries a risk. If another allocation competes with the temporary buffer when little space remains, Chrome can end the tab.
- **Waiting.** The pool discards idle memories first. A worker waiting for growth can get `ENOMEM` after a 2 s wait and 20 retries at 100 ms intervals. A new container waits up to 5 s for room before reporting that Cauldron is full.

### Process memory layout

The emulator and a Linux program share a WebAssembly memory. These addresses apply to most large programs. Small programs load the emulator at a lower address.

| Address | Contents |
|---|---|
| `0x0000_0000` to `0x0000_FFFF` | Never mapped |
| `0x0001_0000` on | The program. Go programs begin right here, C programs at `0x0040_0000`, and neither can be moved. Position-independent programs are loaded at `0x0040_0000` too. The heap (`brk`) follows |
| `0x0600_0000` on | Shared libraries, each at a place that depends on its file |
| `0x0E00_0000` on (`guest::base()`) | The emulator: static data, up to 4 MB, then its tables, its heap, and the stacks and CPU states of all threads |
| `0x0F80_0000` to `0x0FFF_FFFF` | The stack of the main thread, 8 MB. If `RLIMIT_STACK` is higher when the program starts, the stack ends further up, and is at most 256 MB large |
| `0x1000_0000` on | `mmap`, first fit from the bottom |
| `0xBE80_0000` to `0xBFFF_FFFF` | Only for the emulator itself, when the program has taken all other addresses |
| `0xBFFF_FFFF` | The end. Only a memory that goes on [behind the shared window](#memory-behind-the-shared-window) grows beyond it, so any access there traps |
| `0xC000_0000` to `0xFFFF_FFFF` | The shared window. See [Shared memory](#shared-memory) |

- The memory begins with everything up to the end of that stack, and grows when a mapping needs it. The browser only uses RAM for pages that something was written to. Reserving addresses with `PROT_NONE` does not grow it.
- A memory has no holes, and its size counts. It reaches up to the last page that the program has opened. On Linux, Chromium gives a page 8, 16 or 32 GB for all memories together (`RLIMIT_DATA`), by the RAM of the PC, no matter how much of them is used, and on Windows they count as promised. On a Mac they cost nothing. When that is full, no memory can grow. So what programs open has to be far down (`cpu/crates/linux/src/reservations.rs`):
  - A reservation of 256 MB or more leaves 256 MB in front of it, as long as there is room. Programs open little of one, mostly at its beginning, and what they map later is in front of it.
  - The emulator can ignore a high address hint. `mmap` can return a lower address when a program such as V8 asks for a random one. A repeated request for the same address gets it.
  - With `MAP_FIXED_NOREPLACE`, only reservations of 256 MB or more are refused, and only until the program has asked 16 times for the same size, as with [far addresses](#far-addresses). Java tries three places between 2 and 4 GB for its heap, and then takes any. The heap is as large as before, and its short references stay in the fastest mode (`Compressed Oops mode: 32-bit`).
  - What gets lost: on Linux, a program gets each of these addresses at once if nothing is there. One that gives up after the first attempt does not work here.
  - Open pages count even if a program never uses them. For example, Node opens 256 MB for its code with one `mprotect` call. If an access traps in the middle of a translated region, the register values may be stale, so execution cannot simply resume at that instruction.

  | Program, idle | Reserved and not opened | Open | Highest open address |
  |---|---|---|---|
  | A server in Go (Caddy) | 1,148 MB | 127 MB | 1,024 MB |
  | Node 24 | 384 to 640 MB | 410 MB | 1,024 to 1,152 MB |
  | .NET 11, a web app | 2,095 MB | 207 MB | 1,400 MB |
  | Java 25, a web server | 1,335 MB | 220 MB | 1,941 MB |
  | The same with `-Xmx256m` | 552 MB | 220 MB | 1,186 MB |

  Each row shows one start. The runtime can allocate up to an eighth more memory to avoid frequent growth.
- A new mapping begins as zeros. Writing them would make the browser use RAM, so the emulator remembers which pages may hold something else (`cpu/crates/linux/src/used.rs`). Only these are cleared before they are used again, copied for `fork`, and saved. Translated code does not say where it writes. So everything that the program may write to counts, with one exception: Node makes 256 MB writable for its code, and gives them back with its next call. When `mprotect` opens 16 MB or more that nobody has used, only the interpreter runs until the next call, and it notices the first write (`Memory::protect`).
- `malloc` of glibc reserves 64 MB for each thread. When there is no room for a mapping, all of them give back what they have not opened. The rest of such a heap then only exists on paper (`cpu/crates/linux/src/reservations.rs`). Programs with 40 threads, such as Vite's bundler, need more addresses than there are otherwise.
- Reservations that do not fit get [far addresses](#far-addresses). These programs need that, and there is one way for all of them: WebAssembly in Node.js 22 and older, also for `fetch` (10 GB for each memory), later versions (4 GB), JavaScriptCore in Claude Code (32 GB), and programs made with GraalVM, such as the XML server in Red Hat's extension (32 GB).
- Layout is the same on every run. Nothing is random, so translated code can be reused. A library is at the same address in every program, unless something else is already there.
- The emulator has four places, and the same code is linked for each of them (`cpu/build.mjs`), so that all addresses in it stay constants. A process gets the first one that its program fits below:

  | File | It begins at | The memory of a process begins with |
  |---|---|---|
  | `emulator-96m.wasm` | `0x0600_0000` | 128 MB |
  | `emulator.wasm` | `0x0E00_0000` | 256 MB |
  | `emulator-1g.wasm` | `0x3E00_0000` | 1 GB |
  | `emulator-3g.wasm` | `0xBE00_0000` | 3 GB, all that there is |

  - Small programs that end below `0x0300_0000` use `emulator-96m.wasm`. Examples include shells, nginx, Redis and Postgres. A smaller memory leaves more room for other processes under Chromium's [memory limits](#webassembly-memory-limits) on Linux.
  - The last two are for programs that cannot be moved and reach far up, such as Claude Code, Codex and GitHub's Copilot.
  - The heap ends at the first library. So `brk` can add at least about 60 MB in a small program, and 130 MB in others. Linux has no such limit. glibc, musl, perl, awk and bash go on with `mmap` then. A program that only knows `sbrk` would run out of memory.
  - Everything around it moves along: the libraries in front of it, the stack and `mmap` behind it. The libraries have 32 MB in a small program, and 128 MB in others. A library is at another address there, so its translations exist twice if a container has both kinds. `mmap` first uses what a large program has left below, except for 128 MB behind its end, where the heap grows.
  - The kernel reads in the headers of a program where it ends (`programEnd` in `Start`), and `emulatorFor` in JavaScript takes the emulator. That a memory is larger at the beginning costs no RAM. But on Windows it counts as promised.
  - Page 0 of the memory says at address 16 where the emulator begins. Other threads, the child of a `fork` and a machine that was saved find the right one there. JavaScript tells the kernel's instance where the bytes about the pages are (`host.set_page_table`). Translated code imports this address as `env.pages`, so it does not depend on the emulator.
- Bad addresses become SIGSEGV or SIGBUS with the exact address (`si_addr`). Go, Java and .NET turn null pointers into errors that the program can handle, and others count on the page without access below a stack. On arm64, the top byte of an address is ignored, as on Linux.
  - One byte for each 4 KB of the process's own memory says what the program may do there: 1 to read, 2 to write, 4 to execute, as in `mmap`, and 0 if nothing is mapped. They begin 9 MB behind the beginning of the emulator (`guest::pages()`), which is usually `0x0E90_0000`. The emulator's memory map writes them, and its table has the rest.
  - The kernel looks at it when it copies something for a call of the program, and answers with EFAULT. Reading and writing files stops right before the forbidden page, as on Linux.
  - The interpreter looks at this byte for every access, which costs nothing that can be measured. Everything that is not simply allowed takes a slower way (`guest::memory::may_read`, `may_write`), also the shared window.
  - If only one end of the access is in a forbidden page, it is noticed if that is the upper one.
  - Translated code does not look at the byte each time. That costs a program 13 % and more. It always looks where the page is all that an access is about (`is_watched` in `cpu/crates/arm64/src/translate/loads.rs`): when a function stores its return address, when a zero is written a page or more below the stack pointer, so that a full stack shows, and for loads without a result, with which Java stops its threads.
  - A process that counts on rights gets the look at every access, for good (`memory_mode::RIGHTS`). It shows that when it has a handler for SIGSEGV and then takes the right to read or write away from pages in which it has put something (`Memory::counts_on`). Garbage collectors find changed pages like that. From then on, when `mprotect` returns, no other thread goes on with the old rights. Pages with nothing but zeros do not count (guard pages of new stacks), nor code, nor files that can only be read, nor the data of libraries, which the loader makes read-only. So Node, Claude Code, Python, .NET, Java, Go and PHP do not pay for it, and Ruby only when it moves its objects together (`GC.compact`), which needs it. `tests/guest/page_rights.c` tests it.
  - What is not noticed then: in all other processes, a forbidden access goes through once the code is translated. So it does if a program takes the rights away first and gets its handler later, or wants to hear of changes to its own code. After `munmap`, another thread can go on for a moment.
  - It also leaves the region before an instruction whose base register is a null pointer. Then the interpreter runs the instruction, and the registers in the signal frame are exact. Java and .NET look up the address of the instruction, so a trap in the middle of a region is not enough for them.

### Far addresses

A Linux program can reserve tens of gigabytes of address space while using only a fraction of that memory. Cauldron's emulator uses 32-bit offsets into a 4 GiB WebAssembly address space. About 3 GiB is normally available to the program. The actual memory starts smaller and grows as needed. The emulator uses [far addresses](../cpu/crates/linux/src/far.rs) to represent large reservations and assign backing memory to the parts the program uses.

Some programs also depend on the exact addresses they receive. Java requests a 1 GiB region for classes at a multiple of 4 GiB. MongoDB's allocator, tcmalloc, uses high address bits to distinguish the purposes of its 1 GiB reservations. JavaScriptCore needs its heap at a particular offset from a multiple of 32 GiB.

#### Translating a Linux address

As long as all addresses fit below 4 GiB, the emulator can use them directly. When a reservation no longer fits or a program requires a higher address, the emulator enables far address translation for the rest of that process's lifetime.

The emulator divides the Linux address space into 64 MiB ranges. For each range, it stores a table entry that tells translated code how to turn a Linux address into an offset in WebAssembly memory. This lets the program use a high address while the data lives in a gap below 4 GiB.

- The table has 2^21 entries, enough for a 47-bit address space. It occupies 8 MiB of virtual address space. Only pages written to need physical memory. The kernel and `strace` find the table pointer at address 32.
- Translated code loads the entry for each 64-bit pointer access. It computes `place = (address | 0xFC00_0000) + entry` with 32-bit arithmetic. A zero entry points into the unreachable last 64 MiB below 4 GiB, so a zero-initialized table traps accesses to unmapped ranges. Entries for addresses below 4 GiB let both cases use the same calculation.
- Translated code imports the table address as the constant `env.far`. A worker removes its translated regions when the next program uses a different table address. Translation cache keys include `guest::memory_mode`.

#### Backing a reservation with memory

A reservation alone needs no backing memory. When a program starts using part of it, the emulator assigns that part a window in WebAssembly memory. A window initially covers up to 256 MiB and can grow into available space. Distant parts of one reservation can use different windows. A process can have up to 256 reservations and 512 windows.

The 64 MiB ranges beside a window use the same translation offset. This matters for an instruction such as `ldr x0, [x1, #-16]`. The base address in `x1` can be just past the window even though the load falls inside it.

Under memory pressure, `shrink_windows` releases unused space around the occupied parts of each window. Successive passes leave 16 MiB, then 1 MiB, then no padding. A growing window can also take unwritten space from a neighbor. In tests this allowed 200 WebAssembly memories and a 1.2 GB allocation to fit alongside eight of them.

#### Choosing a far address

A low address avoids translation overhead. Before enabling far address translation, the emulator initially declines a program's requests for a particular high address for a reservation of at least 256 MiB. It permits the request after 16 attempts at the same size. Java generally accepts a different heap address after 13 attempts. For class storage it retries at least 30 times, and tcmalloc can retry 1,000 times.

- Once a process uses far addresses, the emulator can assign them directly to reservations over 512 MiB. This leaves the low address space available for smaller allocations.
- For smaller address hints, the emulator favors addresses the program previously reserved. JavaScriptCore reserves 32 GiB, releases most of it and requests parts of the same range again. V8 can suggest random addresses for pages it may later mark executable. Far addresses don't support executable pages.
- Readable reservations initially contain zeros. The interpreter assigns backing memory to a page on its first read.
- A glibc heap needs 64 MiB alignment. With many threads, small heaps can occupy every aligned starting point. In a Neo4j run with 50 threads, Java couldn't find 64 contiguous MiB for classes even with 1 GiB free. Once a process uses far addresses and fewer than 16 aligned slots remain, the emulator places new heaps at aligned far addresses. Their backing windows initially need only a 4 MiB gap.
- A second mapping of shared memory uses an alias above 4 GiB. When the process uses a translation table, the alias has a translation offset of zero.

#### Limits of far addresses

A process can still use only 3 to 4 GiB at once. A window can't move. Making previously written pages inaccessible with `mprotect` leaves their backing memory in the reservation. Unmapping them with `munmap` removes the backing mappings.

If a window can't grow, `mprotect` can return `ENOMEM` despite free space elsewhere. The [`far_at_random` test](../tests/guest/far_at_random.c) exercises this limit with a mix of mappings, reservations and permission changes. Its refusal count includes failures from both `mmap` and `mprotect`.

- A mapping that needs all its memory at once must fit. A fully writable 16 TB AddressSanitizer mapping exceeds that limit.
- Executable mappings at far addresses fail with `ENOMEM`. SBCL requires them and cannot start. The emulator also doesn't support `mremap` at far addresses.
- The interpreter and kernel detect invalid addresses. In translated code, an invalid address in a window's 64 MiB range or a neighboring range can reach other data in the same process. Other invalid far addresses trap.

### Memory behind the shared window

A process normally uses the first 3 GiB of WebAssembly memory for private data. Addresses above that point expose a section of the container's shared memory called the shared window. A program with many threads can run out of private address space. For example, .NET reserves about 2 GiB per process and 8 MiB for each thread's stack, so `dotnet watch` can exceed 3 GiB.

When `mmap` can't find space for private pages, the [emulator](../cpu/crates/linux/src/beyond.rs) can place them beyond the part of the shared window that the process needs. It gives the program [far addresses](#far-addresses) for these pages. Depending on existing shared mappings, the process can gain up to 704 MiB. The value reported by `ulimit -v` stays at 3 GiB because programs use it to size their reservations.

#### Locating the extra memory

The shared window ends at `0xD000_0000` (`guest::FIRST_BEHIND`) or higher. Address 20 in process memory stores the boundary. If existing shared mappings extend beyond the usual boundary, the emulator puts it 64 MiB past the last mapping to leave space for more files. When space is tight, it places the boundary immediately after that mapping.

Only processes using this extra space have a WebAssembly memory larger than 3 GiB. JavaScript uses the size to identify them. The maximum size is 65,535 pages, leaving an address that always traps. Only addresses with translation offset `0x1000_0000` (`guest::DISTANCE_BEHIND`) can reach this extra memory. The kernel and `strace` use the offset to detect invalid addresses.

#### Sharing files and allocating heaps

The kernel allocates from the first 256 MiB of shared memory first. Each process can map only addresses visible through its own shared window. If another process has already mapped a file outside that window, the kernel can supply a private copy when no process can write the file. Otherwise the mapping fails with `ENOMEM`.

Read-only copies can occupy the extra private space. They keep the restrictions of the shared mapping, so `mprotect` can't make them writable. In particular, .NET maps its libraries read-only.

A glibc heap must start on a 64 MiB boundary. There are at most 60 possible starting points, and .NET reserves about half of them. When the lower addresses are occupied, a new heap can start beyond the shared window with 4 MiB and grow as space allows.

When a thread can't get another heap, glibc tries to map pages for the individual allocation before falling back to the main `brk` heap. This produced hundreds of thousands of mappings in `dotnet watch`. To encourage reuse of the main heap, `Memory::map_for_thread` declines those individual mappings while `brk` has room. Threads that never had a heap still get the pages.

#### When a reservation fails

Even with extra space, the emulator can't provide one contiguous private region of about 2.4 GiB or more. Java can fail at startup with `Error occurred during initialization of VM` and `Could not reserve enough space for 3145728KB object heap`. In tests, `-Xmx2G` worked. With `-Xmx2400m`, Java 21 for Alpine started but Temurin 25 failed. Without `-Xmx`, Java selected 1 GiB.

When the extra region also fills up, programs receive `ENOMEM`. The emulator reserves 24 MiB for itself so it can still report the error.

### Shared memory layout per container

Each container has one shared memory of up to 15,360 pages (960 MiB). Programs see it starting at `0xC000_0000`. An address `a` in that window corresponds to offset `a - 0xC000_0000` in shared memory. The last 64 MiB below 4 GiB must remain empty because invalid [far addresses](#far-addresses) point there.

- The first page holds check-in flags. Thread slot `n` has a 32-bit flag at offset `n * 64`. The kernel sets the flag to signal, stop or pause a thread. Programs only read it.
- The kernel allocates the remaining pages to shared mappings.
- The kernel thread runs outside all containers. It calls `host.set_flag` so JavaScript can update the correct container's memory.

Each container needs its own shared memory because a program can change everything in its own process, including its emulator. See [Memory isolation limits](#memory-isolation-limits).

---

[Technical reference](reference/README.md) | [Documentation](README.md) | [Cauldron overview](../README.md)
