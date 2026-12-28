# Container runtime architecture

[Documentation](README.md) / [Technical reference](reference/README.md)

[wci](how-it-works/engine.md), Cauldron's container engine, asks the runtime to start a program inside a container. The runtime supplies workers so programs run off the editor's main thread. On a worker, the CPU emulator runs a supported Linux binary from the image. [Baba Yaga](how-it-works/kernel.md) is the kernel the programs share. It gives each process an ID, resolves paths inside its container and handles calls to read files, open connections and write output.

[How Cauldron works](how-it-works/README.md) follows a project from the editor to the terminal. The contracts here cover the boundaries between the engine, runtime, emulator and kernel.

- [Runtime components](#runtime-components) and [engine interfaces](#engine-interfaces)
- [CPU emulator](#cpu-emulator) and [Linux system calls](#linux-system-calls)
- [Kernel](#baba-yaga-kernel), [workers](#worker-and-memory-pools) and [isolation](#memory-isolation-limits)
- [Disk and write durability](#file-storage-and-write-durability), [disk limits](#disk-usage-and-limits) and [image storage](#image-storage-and-registry-access)
- [Gossamer virtual network](#gossamer-virtual-network) and [live statistics](#live-process-and-network-statistics)
- [Kernel host calls](#kernel-host-interface) and [saving and restoring state](#saving-and-restoring-machine-state)
- [WebAssembly memory limits](#webassembly-memory-limits), [process layout](#process-memory-layout), [far addresses](#far-addresses) and [shared memory layout](#shared-memory-layout-per-container)

## Runtime components

To start a container, wci passes its configuration to `RuntimeHost.start`. The runtime sets up the mounts and network before starting the main program. To run another program in an existing container, a client asks wci to [create and start an exec](docker-api.md#running-a-command-in-a-container). wci checks access and uses the container's working directory unless the client overrides it. It passes the command and options to `RuntimeHost.exec`. The new process uses the existing mounts and network.

Both paths use the same steps to launch a Linux binary.

1. **Find the executable.** Baba Yaga looks up the program inside the container. For a name without a slash, it searches the program's `PATH`.
2. **Load the binary.** The runtime assigns a worker to the new thread. On that worker the emulator's [Linux loader](../cpu/crates/linux/src/loader.rs) maps the executable and its program interpreter, if present, into process memory and prepares the initial stack.
3. **Execute the instructions.** The [emulator](how-it-works/programs.md) interprets x86-64 and arm64 instructions. It translates frequently used arm64 code to WebAssembly (Wasm). Tools already built for Wasm, such as `cauldron`, run directly on a worker under the same kernel through [wosix](how-it-works/kernel.md#wosix).

Ordinary system calls run kernel code on the same worker as the calling program. The separate kernel thread handles work that needs the browser, such as assigning a worker to a new thread and forwarding terminal input and output.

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

**Example in `shop-dev`.** With [the example file](using/editor.md#running-a-file) saved and `shop-dev` running, enter `docker exec shop-dev node sum.js` in Cauldron's bundled terminal. The container has a Node.js image, a writable layer and a project volume mounted at `/workspaces/shop`. The Linux executable `node` comes from the image. It opens `sum.js` in its working directory on the volume.

The kernel resolves that path in the project volume and checks its file cache. If the data is missing, the calling thread waits for the disk worker to fetch it from browser storage. Node writes `The sum is 6` to standard output. The runtime passes those bytes back to wci, which streams them to the client. The client reads the command's exit status. The main process in `shop-dev` keeps running.

Chrome and Node.js can both host the [TypeScript runtime](../machine/README.md). After building the runtime dependencies and preparing the Alpine image, run `node machine/cli.ts run alpine echo hi` from the repository root. Node.js hosts the diagnostic CLI and runtime. Alpine supplies the `echo` program inside the container.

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

- Only the `guest` crate touches guest memory. Everybody else uses its functions, because an address in the shared window is in another memory.
- On the PC, guest memory is a reserved block of 4 GB, and the functions add its base.

### Interpretation and translation to wasm

1. **The interpreter** runs code that is cold. It counts how often each target is reached. The table for that (`heat.rs`) has 64 KB for each thread, and grows up to 1 MB for a program with more code than it can count.
2. **The translator** takes over when a target has been reached 300 times. It turns the code around the target into a region. Translated code keeps guest registers in Wasm locals and reads guest memory directly.
3. **A dispatcher** in Rust connects them, and handles exits.

A **region** is one wasm function with one entry:

```wat
(func (param $cpu i32) (param $pc i32) (param $room i32) (result i64))
```

The lower half of the result is the address where the program goes on, and the upper half is an exit from the table below. `cpu.pc` in the CPU state is not up to date while translated code runs. The dispatcher sets it.

- A region starts by comparing `$pc` with its own address. If they differ, it returns `MISSING` and `$pc`. An empty slot holds a stub that always does this. An open region, see below, has several addresses.
- Then it reads the check-in flag, and looks whether there is room left on the browser's stack. `$room` is the number of bytes. If there is a check-in, or no room, it returns `LOOKUP` and its own address, and the dispatcher does the rest.
- It keeps registers in locals, and stores the changed ones before it leaves or calls. It loads a register where somebody needs it for the first time, but in front of a loop if the loop needs it. The code that stores registers on the way out is shared by all rare exits of a region.
- **Code that has never run is not part of a region.** The dispatcher remembers which targets were ever reached. A branch to one that was not leaves the region. If that happens after all, and often, it gets a region of its own. A translator without a running program can do without this and take everything.
- **A region ends where the thread has another one already.** It jumps there instead of taking the same code again. Otherwise each region has everything that its beginning leads to, up to 400 instructions, and so do all others that lead there. The dispatcher knows the addresses with a region from the table in which it counts (`heat.rs`). That table forgets, and then some code is there twice, which is only slower. Two exceptions: a small function that becomes a part of its caller returns into it, and an open region has to keep an interpreter's main loop together.
- Loops inside a region are real wasm loops. They count down, and leave the region about every million instructions. That is less than a millisecond, so the dispatcher sees the flag soon enough. It is also how a loop gets from the browser's first version of the code to the optimized one. If a region begins inside of nested loops, all of them have the same beginning. Then the innermost one becomes a loop of its own, so that there is something in front of it.
- To jump elsewhere, it does `return_call_indirect` through the table at slot `SLOT_BASE + ((pc >> 2) & 0xFFFF)`.
- **To call a function (`bl`, `blr`), it calls the other region in the same way, but expects to get back.** `ret` returns the address in the link register. If that is the address behind the call, the caller loads the registers it needs, and goes on in the same region, also in the middle of a loop. If it is anything else, the caller returns it too, until the dispatcher has it. This is only a prediction: all registers are in the CPU state during a call, so nothing is lost when it is wrong, and a check-in, a system call or `longjmp` simply takes all of these functions off the stack. Small functions become a part of the region that calls them, under the same rule.
- **Jumps to an address in a register (`br`)** are for `switch`, and in interpreters such as Python's they lead from the code for one instruction straight to the code for the next one. The interpreter and the regions write the last one of them into `Control::jump`, and the dispatcher remembers where each has gone. In the next region with this jump, a **switch** finds the block for each known target. For any other address, the region ends as before, so knowing too little only makes it slower. Jumps with a common target share one switch. Targets that are more than 16 KB away are probably other functions, so they get regions of their own, and so does everything that `br x16` and `br x17` lead to: linkers use these for calls between a program and its libraries.
- If a switch has more than 24 targets, it is only in **open** regions. They have everything that these jumps lead to, up to 5,000 instructions, and are in the slots of all targets: a region that is entered begins with its switch. A new one is made when many new targets have come together, a quarter of what the last one had.
- Instructions that the translator does not know are run by the interpreter, one at a time, from inside the region. So the translator can be incomplete, but never wrong.
- **What traps:** if an access traps in the interpreter, nothing has changed yet, so the state is exact. Then `trapped` reads the instruction again to find the address of the access. If an access traps in the middle of a region, the registers in the CPU state are those from the last time that the region stored them, and `cpu.pc` is where it began, with the bit `Control::IN_REGION`.
- **When the emulator itself breaks**, the process ends as if SIGKILL had hit it, and the log of its container says that it was Cauldron and not the program (`runEmulated` in `machine/src/program-worker.ts`). There are two signs for it: a trap while `trapped` still explains the last one, and a trap while the thread holds one of the emulator's own locks (`cpu/crates/linux/src/lock.rs` counts them in a wasm global, so for each thread). What such a lock protects may be half changed, and everybody who needs it would wait for ever. The memory is not used again. A mistake of ours outside of a lock still looks like one of the program.
- **So a region looks at an address before it uses it.** If it is below 64 KB or above 4 GB, the region stores the registers as they are and returns `INTERPRET`, with its own entry in `cpu.exit_info`. The interpreter then runs into the trap, with an exact state. All of this costs little, and finds null pointers and nearly all wild ones.
  - One check is for several addresses. A block first uses them, also those that it loads or computes itself, and checks all of them together in front of the next instruction with an effect: a store, a call, or anything else that cannot be done twice. Up to there it has only loaded something. So it leaves as if it had not begun, and the interpreter does the same again. In between, a wrong address does no harm: below 64 KB there are only zeros. Behind the end of the memory, the load traps, and then the state is not exact.
  - If a loop only reads a register or moves it upwards, that register is checked once, in front of the loop.
- **Such a check can be wrong, but then it is only slow.** A loop may end before it uses a pointer, in `[x0, x1]` the address can be in either of the two, and a pointer can have a tag in its top byte, which the CPU ignores. Then the interpreter has no trouble with the code. The dispatcher writes down which registers held no address in this place, and when that has happened often, the region gets a new translation, which expects nothing of these registers there.
- **What a region does not notice**, so that the state is not exact: a stack pointer or a thread pointer (`tpidr_el0`) that points nowhere, a wrong index next to a good base register, a pointer that a loop moves upwards out of the memory, an address of the container's shared memory with nothing behind it, and an address up to 4 KB below a register that was looked at, or up to 64 KB above it.
- **The translator does not need a running program.** `translate::Translator` gets code bytes, their address and a list of entries, and returns a module.
- Condition flags are stored as what they follow from: which instruction set them, and its operands (`flags`, `flags_a` and `flags_b` in `Control`). The dispatcher works them out before anybody else sees the CPU state. If the code where a region jumps to sets the flags again before it reads them, the region does not store them, and then the CPU state has old ones. It only looks at code that cannot change.

Exits, as returned by a region:

| Value | Name | Meaning |
|---|---|---|
| 0 | `LOOKUP` | Go on at this address |
| 1 | `CALL` | A system call. The address is behind the instruction |
| 2 | `INTERRUPT` | The check-in flag is set. Only the dispatcher returns this |
| 3 | `BREAK` | A breakpoint instruction at this address |
| 4 | `UNDEFINED` | An instruction that does not exist, at this address. On arm64 also if the address is not a multiple of 4 |
| 5 | `CODE_CHANGED` | The program changed code (`ic ivau`), address in `cpu.exit_info`. The dispatcher calls `changed` and goes on, so nobody outside sees this |
| 6 | `FAULT` | The instruction at `cpu.pc` did something forbidden, such as a division by zero. `cpu.exit_info` has the signal in its lower half and the signal's code in the upper one. Only x86-64 has this, also for breakpoints (`int3`): there, `cpu.pc` is behind the instruction, as on Linux |
| 7 | `MISSING` | There is no translated code for this address, or it is outdated. Nothing has run. Only the dispatcher sees this |
| 8 | `UNUSUAL` | The region needs the CPU in its usual mode, and it is in another one. Nothing has run. The dispatcher lets the interpreter run this code up to the next jump |
| 9 | `UNWIND` | Like `LOOKUP`, but no region goes on after it. For an instruction that has changed the mode, or code that somebody is running |
| 10 | `INTERPRET` | The interpreter has to run the instruction at this address, because it will probably trap. Only the dispatcher sees this |

**The usual mode** is about floating point. The program can change how numbers are rounded, and a flag says if a result was ever inexact. Checking both for each instruction would be slow. So a region with floating point only runs if numbers are rounded as usual and the flag is set already, and checks that once, where it begins. When the instruction for one of them (`msr fpcr`, `msr fpsr`) changes something, all regions on the stack have to end. If the flag stays off because all results are exact, the emulator sets it after 1000 tries.

### arm64 instruction support

- The emulator supports ARMv8.0 and a few later features, including atomic instructions (LSE), `ldapr`, CRC32, and the instructions for flags, rounding products and dot products. `HWCAP` in `cpu/crates/arm64/src/interpret/system.rs` is the list for programs. Everything newer is undefined, so that a program never uses something that does not work.
- **When an instruction traps**, `cpu.pc` is its address, and the general registers are as before it. A handler can repair a register and have the instruction run again. `Architecture::fault_address` finds the address for the signal. If the instruction loads several vector registers, some can be loaded already. That is the same on a real CPU.
- **Exclusive loads and stores** (`ldxr`, `stxr`) are a compare-and-swap against the value that was loaded. So a store also succeeds if somebody has changed the value and changed it back in between.
- **Atomic access to 128 bits** (`casp`, `ldxp` and `stxp` with two 64-bit registers) takes one of 64 locks, because wasm has nothing for that. These instructions are atomic among each other. A store of another kind to the same 16 bytes at the same moment can get lost, and an ordinary load can see half of a change. In memory that several processes share, they are not atomic between processes. The child of a `fork` has to call `release_locks`, because a thread that does not exist there may have had one.
- **An atomic access that is not aligned** gives SIGBUS. Newer CPUs allow it within 16 bytes, an ARMv8.0 does not.
- **Changed code:** only `ic ivau` exits with `CODE_CHANGED`. The 64 bytes around the address can be different. `dc cvau` does nothing, and `CTR_EL0` says that it is not necessary.
- **The clock** (`cntvct_el0`) counts nanoseconds, with the function that `arm64::set_clock` was given. Without one, it is always 0.
- Pointer authentication, BTI and unknown hints do nothing. `TPIDRRO_EL0` is 0. The registers that describe the CPU can be read, as Linux allows it.

### x86-64 instruction support

- The emulator supports everything up to SSE4.2, `popcnt` and `cmpxchg16b` (x86-64-v2), and `cpuid` says exactly that. AVX, BMI, AES and `rdrand` are undefined. Programs that ask first find another way. Those that are compiled for a newer CPU end with SIGILL.
- **Intel's manual decides what is right,** because there is no x86-64 CPU here to compare with. The [x64-check instruction tests](../cpu/crates/x64-check/README.md) compare results with QEMU and the FEX-Emu tests and list the cases in which QEMU is wrong.
- **The order of memory accesses:** x86-64 programs expect other threads to see their writes in the order of the program. An ARM PC does not do that by itself. So as soon as a process has a second thread or shares memory, its accesses are atomic ones, or have a fence next to them. A process with one thread does not pay for it, and neither does an x86-64 PC. `cpu/crates/x64/src/interpret/memory.rs` has the reasons.
- **When an instruction traps**, `cpu.pc` is its address, and nothing has changed yet. An instruction with `rep` has done some of its steps, and the registers say how many are left. That is the same on a real CPU.
- **`cmpxchg16b`, and `lock` with an address that is not aligned,** take one of 64 locks, with the same limits as `casp` on arm64: they are atomic among each other, but not with ordinary accesses, and not between processes.
- **Precision:** SSE rounds as `mxcsr` says, and sets the bits for its errors. The x87 unit calculates with 80 bits, in software.
- **The clock** (`rdtsc`) counts nanoseconds, with the function that `x64::set_clock` was given.
- There are no 32-bit programs: `int 0x80` and far jumps are undefined.

### Self-modifying x86-64 code

x86-64 programs may write over their own code and run it, without any instruction that says so. So the x86-64 CPU has to know whether code is in memory that is both executable and writable. It asks `guest::code::find(pc)` when it sees code for the first time. The memory map in `linux` answers, through a function that it sets at the start.

- **Not writable:** the code is decoded once, until `code_epoch` changes.
- **Writable and executable:** the CPU keeps a copy of the code's bytes, and compares it each time before the code runs.
- **Not executable or not mapped:** `FAULT` with SIGSEGV.

### Code change notifications

A program can also make or change code and say so, as compilers for JavaScript do. arm64 programs always say so (`ic ivau`), and `munmap`, `mmap` and `mprotect` say it for all programs. The function tables of the other threads still have the old translations then, and nobody can reach into those.

- So each region for code that is not from a file (key 0) has a word in the memory of the process, which it reads each time before it runs. If the word is 0, the region returns `MISSING`.
- `guest::changes::changed(start, length)` sets the words of all regions with code between these addresses to 0. Then all threads know at once. `watch` makes such a word. A region follows jumps, so its code can be in several places, and only a change in one of them counts. A compiler calls `changed` for each 64 bytes that it has written, and .NET has 100,000 regions, so they are sorted by their addresses.
- A program can change the function that is running, or the one that has called it. So if `changed` has found a region, everything that this thread runs returns `UNWIND`, up to the dispatcher. In another thread, a region that is running goes on with the old code until it returns, calls Linux, or has looped for a while. A real CPU does that too, but only until the next `isb`.
- Code from a file needs none of this. When its mapping changes, `code_epoch` does too, and JavaScript takes the old regions out.

### Reusing translated code

- A translation belongs to a file: the identity of its contents, the offset, and the address where it is mapped. The next process that maps the same file at the same place can use it.
- **The identity of a file's contents** is four numbers. For a file that is still as its image has it, they are the first three quarters of the layer's digest and the place of the data in the layer, with the highest bit set in the first number. So they are the same in all images that have the layer, in all containers, and on the next visit. For all other files they are the device, the node, the time of the last change and the size. That bit is 0 then.
- Each worker has a function table of its own. JavaScript (`machine/src/jit.ts`) remembers what is in it, also when the program has ended and its memory was cleared. So a worker keeps what is still right for its next program.
- `SLOT_BASE` is 8192. The emulator's own functions are below it. JavaScript makes the table larger and puts the stub in all slots.
- The first section of a translated module is a custom section with the name `regions`. After the name, it holds the address of each region in the module, as 32-bit numbers. This tells JavaScript which slots the module fills.
- The emulator calls `jit.map(start, length, key, …)` for each mapping with code. `key` is a hash of everything that a translation depends on: the identity of the file, the offset, the addresses where the mapping begins and ends, and what the process's addresses can mean: whether it uses shared memory, or has high or far addresses (`guest::memory_mode`). The end counts too, because a region can go on far behind its first address. If a program changes one page in the middle, what is in front of it and behind it gets other keys. JavaScript empties the slots of regions in this range that came with a different key. With the same key as before, they stay.
- All regions in a module belong to the same key. JavaScript keeps the modules by key in a library (`machine/src/code.ts`), which is in shared memory, together with an index of their regions. What one thread has translated, all others can use at once, in this program and the next ones.
- **A module only gets into a worker's table when the program there looks for one of its regions.** Each thread has a worker, and most threads do little but wait. A module takes 5 to 10 KB in every table that has it, so a program like Vite would need hundreds of MB for tables that nobody uses.
- **Each container has a library of its own**, because a hostile program can put any code into it, under any key. What all containers share comes from a translator outside of all programs, see below.
- **The kernel thread keeps the library's modules** while the container runs (`modules` in [pool.ts](../machine/src/pool.ts)). V8 can reuse compiled code across short-lived processes in the same container as long as a reference to the module remains.
- **`jit.find(address)`** looks for a region that begins at this address. If it is in the library, JavaScript puts its module in the table and returns 1. The emulator asks when an address is reached for the second time, and again before it translates it. So a program begins with everything that was translated for it before, in any worker. An answer of 0 takes a few tenths of a microsecond, a module from the library 5 to 10. It is also the way to get a region back that has lost its slot to another one. If the right region is in the slot already, the answer is 0: the emulator has tried it, so the code must have changed.
- The key is 0 for code that is not from a file, or no longer the same as in the file. Such regions are forgotten when the program ends, and until then the program says itself when it changes code.
- When a mapping changes, the process's `code_epoch` goes up. A thread compares it after each call and at each check-in, and then calls `jit.map` for all mappings with code. New threads, and the child after a `fork`, do the same before they run anything.

### Sharing translations across containers

A new container has an empty library, and every `cauldron run` makes a new container. Without more, Python would translate the same 2,300 regions each time, which takes about a second. So files that are still as their image has them have a second way.

1. When `jit.find` knows nothing about an address in such a file, the worker writes it down: as warm the first time, when a program has reached it twice, and as hot the second time, when the program would translate it. It sends these lists to the kernel thread soon after the start, every second while the program asks for more, and right before the kernel hears of its end.
2. When the program is over or has stopped asking, the kernel thread (`machine/src/translations.ts`) reads the code from the file, in pieces of 1 MB. For each one it opens the file, checks that it is still the same, and closes it again, because a container with an open file cannot be removed. When a container goes, it reads at once what is missing.
3. A worker outside of all programs (`machine/src/translator.ts`) puts regions for the hot addresses in one module. An address that is inside of another region does not get its own. The regions go through warm code too, but not through code that no program has reached. With all of the code, the modules would be four times as large.
4. Then the same worker calls each region with a wrong address. The region comes back at once, but now the browser has compiled it, for all workers.
5. The next message that starts a program brings the modules that its worker does not have yet. `jit.find` puts all regions of one in the table as soon as the program looks for any of them.
6. If an address is hot again for a program that has the module, programs come in right there. The next module has a region for it.

What a program says is only a hint. A wrong address costs a little time, and its region does what the interpreter would do there. A hostile program could still ask for more and more, so there are two limits:

- **Work:** each container can cause 30 seconds of it, and later 20 ms in each second. If the translator breaks, the container that asked does not get any more.
- **Memory:** a module needs about 6.5 times its size, with V8's machine code. When there is no more room, the container that uses the most gives up what was not in use for the longest time. But for more code of its own, it does not give up what was in use a minute ago. Otherwise a build whose programs need more than there is would throw out what it asks for again a moment later.

The translator is `cpu/dist/translator.wasm`, from `cpu/crates/translator`:

| Export | Purpose |
|---|---|
| `reserve_code(length) -> address` | Room for the code |
| `reserve_targets(count) -> address` | Room for the addresses that should get regions, as 32-bit numbers |
| `reserve_seen(count) -> address` | Room for all addresses that programs have reached |
| `translate(machine, start, always, memory_mode) -> address` | Translates what is there. `start` is where the program has the code. The first `always` targets get a region of their own, the others only if no other region has them. Returns the address of four numbers: where the module is and its length, where the addresses of its regions are and how many. Returns 0 if it does not know the processor |

If two regions of a module have the same slot, it goes to the first one, and the module exports the other one under its address, as in `4005a0`. JavaScript keeps it for `jit.find`.

### Memory cost of translated code

The browser can use much more memory than a container reports. In Chrome 159, a .NET web app running under `dotnet watch` used 6 to 8 GB for the page while the container reported 256 MB. Most of the difference came from translated code. These measurements are examples from individual runs.

- **A module costs 25 to 28 KB**, however small it is, because V8 gives each one a page for its code. **The code costs 4.3 to 5 times its size in wasm:** V8's copy, its lists, and the machine code of the first compiler. Hot code has that of the second one as well.
- **The start of that web app makes 36,000 modules** for code that .NET generates (460 MB of wasm, only for the worker that made them) and 8,300 for files (600 MB, for the whole container).
- **At rest, nothing goes away:** 6.9 GB after five minutes. Of about 90 threads with a worker, 50 are .NET's file watchers. They wake up too often to give their workers back.
- **When the container has ended,** the page keeps 1.6 GB, and an empty one has 0.6. V8 gives the rest to what comes next. Neither memory pressure nor another container changes that.

### Persistent translation cache

Each module from the translator also stays on disk, as a pack (`machine/src/packs.ts`). So the first container of the next visit does not begin with nothing. `machine/src/packs-worker.ts` has them. It also starts the translator's worker, which only lives while there is something to translate, because it needs a lot of memory.

1. When a container is created, or when it starts for the first time after the machine did, the kernel thread asks the worker for the packs of its image. The worker finds the layers of the image in `image-<id>.json`.
2. The start of the container waits for them, but not longer than a second. What comes after that is for the next program.
3. When programs reach something new in a file, that becomes another pack. Packs are never joined. The more a file has, the more new code it takes for another one, so there are never more than about 15.

- **The name of a pack** has everything that a translation depends on: the layer, the place of the file's data in it, the processor, the addresses, the offset, and the process's `memory_mode`. The layer comes first, so the packs for an image are those with the right beginning.
- **Each build of the translator has a folder of its own**, named after the digest of `translator.wasm`. Another build could keep registers in other places, for example. The folders of old builds are deleted, in Node after a day, because worktrees have different ones.
- **A pack is the module as it is**, with one more custom section `seen` at its end: all addresses that programs had reached. The next module for the file needs them.
- **Browsers** have them in Cache Storage. **Node** has them in `.cache/packs` of the project, for all worktrees and tests together. `CAULDRON_PACKS` can name another folder, and the option `packs` of a machine as well. If all packs together have more than 256 MB, those go that no image has needed for the longest time. An image gets at most 48 MB of them, those first that were used last.
- **Browsers keep the machine code as well**, because compiling the regions takes about as long as running them. Chrome only does that for a module that was fetched. So a pack has an address, `packs/CACHE/NAME` next to the scripts, and a service worker (`packs-service.ts`) answers it from Cache Storage. Its scope is `packs-worker.js`, so it sees the requests of that worker and no others. V8 hands its code over when it has compiled nothing new for two seconds, and only as long as the worker is there that has fetched the module. So that worker stays with the machine. The next visit has the optimized functions at once, and V8 compiles the others that have ever run while it loads the pack. The page has to call `keepMachineCode` for this, because only a window can register a service worker. Node cannot keep machine code. For `python3 -c 'print(1)'` in the first container of a visit, that is 1.0 to 1.2 seconds of processor time instead of 1.3 to 1.4, and 1.5 on the very first visit.
- **They are only a cache.** Without room on the disk, or with a pack that is broken, programs start slower, and nothing else is different. A saved machine does not contain them.
- **Nobody else may add any.** In a pack is code that runs in every container, so one from a stranger could do what a hostile program can do, but everywhere.

### Emulator imports and exports

The emulator imports `env.memory` (the process), `env.shared` (through a small module written by hand, because Rust reaches only one memory), `linux_1.*` from the kernel instance, and:

| Import | Purpose |
|---|---|
| `jit.install(address, length) -> i32` | Compiles and instantiates a module from the process's memory. The module fills its table slots itself. 0 means success, 1 that this module does not work, and 2 that nobody wants translated code: then the emulator only interprets |
| `jit.map(start, length, key, file, offset, memory_mode)` | Says what code is at these addresses from now on. See above. `key` and `offset` are `i64`. `file` is the address of what the emulator knows about the file, or 0: what `file_id` has written about it, the length of its path (32 bits) and up to 204 bytes of the path |
| `jit.find(address) -> i32` | Fills the slot of this address if anybody has translated it. Returns 1 if there is code now. See above |
| `host.log(text, length)` | Shows a line to the developer, for example when the emulator panics |
| `host.trace(number, arguments, result)` | For `--strace`: the emulator has handled this call itself. `arguments` is the address of six 64-bit numbers, and `result` is an `i64`. Does nothing if nobody looks |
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

- **Stacks:** the emulator finds its own stack, which is right below the thread's CPU state. The worker only passes `cpu`.
- **First call:** every thread that starts to run calls `linux_1.attach(cpu)` before anything else, also after `resume` and `forked`. So the kernel always knows where the state of each thread is, and the emulator knows its flag and its window.
- **An instance can be used again.** `start` writes all of the emulator's static data anew, so it does not matter that the memory was cleared. An instance for another thread, or for the child of a `fork`, can be created before or after the memory has its contents.
- **`trapped`:** the worker catches the error and passes a signal: 11 for an address beyond the end, 7 for an atomic access that is not aligned, 4 for everything else. If the program goes on, `trapped` returns the address of the CPU state, and the worker calls `resume` with it: because it has a handler, or because the instruction only has to run again. Otherwise the program ends inside of `trapped`.
- **A memory that has just grown:** V8 lets a thread use the old size for a while after another thread has called `memory.grow`. Then atomic instructions, `memory.copy` and `memory.fill` trap in the new part, while ordinary loads and stores work. `memory.grow(0)` makes a thread look again. The emulator does that when it takes the lock of its memory map or gets memory from its heap, and `trapped` has the program's instruction run again. If a memory grows just while a worker receives it, Node 25 never tells this worker, and the old size stays. So `Kernel` in `machine/src/kernel.ts` calls `memory.grow(0)` once for each memory. Chromium 159 told the worker in all of 2,400 tries.
- **How often a memory grows:** as rarely as possible. For each `memory.grow`, also by 0, V8 interrupts all workers with this memory, even those that sleep in a call. Each of them also gets new buffers for all shared memories that it has, and V8 counts those as new data. The kernel thread has all memories, so with 60 of them, 10 calls a second made it collect garbage 6 times a second. So the emulator looks at `memory.size` first, which can be too small but never too large, and starting a program needs no `memory.grow` in a browser. Each of them then writes the new size into every module that it has, and translated code is ten thousand modules in a program such as `dotnet watch`. The kernel once asked for the size like that for each pointer behind the shared window, and that took more time than the program. So the kernel looks at address 20 of the process instead. It writes the size of the shared memory to the last 4 bytes of its page 0, where a new thread looks whether it knows that size already. And a process's memory grows by an eighth at least.
- **A place for lists:** the first 64 KB are never mapped, so the worker can have `ranges` write to their first half. It clears all of them afterwards, because an instance that has not run anything yet has its stack at their end.

## Linux system calls

An emulated program's calls arrive as `linux_1.call(number, a0, a1, a2, a3, a4, a5) -> i64`. All arguments are 64 bits, and the result is Linux's: a value, or minus an error number.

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

```
Delivery, 80 bytes
  0 signal i32      4 code i32       8 pid i32       12 uid u32
 16 status i32     20 reserved      24 value u64     32 address u64
 40 handler u64    48 flags u64     56 restorer u64  64 old_mask u64
 72 done u64
```

`old_mask` is what the signal frame has to restore. After `ppoll` or `sigsuspend`, that is the mask from before the call.

`done` says how much of the interrupted call is already done, such as the bytes that a `write` has written. If it is not 0, that is the result of the call, and nobody makes it again. For a call at a socket with a time limit it is `-EINTR`, because Linux does not restart those, whatever `SA_RESTART` says.

For `CLONE_PIDFD`, the emulator calls `pidfd_open` for the new child. It adds bit 31 to the flags, because somebody else may have waited for the child by then: the file then stands for a process that has ended.

### Signals

- The kernel handles signals that end, stop, continue or do nothing. It only raises the flag for signals with a handler.
- A call that a signal interrupts returns `-EINTR`. The emulator then calls `take_signal`. If there is a handler with `SA_RESTART`, and the call is one that Linux restarts, the emulator goes back to the instruction before it builds the frame. If there was no handler after all, it repeats the call.
- **Whoever takes a signal** calls `process::take_signal`: before a handler, in `rt_sigtimedwait`, and when somebody reads a `signalfd`. A timer may wait for that.
- `fork`, `vfork` and `start_thread` also return `-EINTR` if the thread has a signal to take. So a signal for a whole group, such as from Ctrl-C, cannot miss a new process. The emulator makes them again after every handler, as Linux does.
- **A child gets the memory of one moment.** The copy takes about 1 ms for each 8 MB, and Linux never shows a child what a thread has written last without what it has written before that. So the emulator calls `hold_others(1)` before `fork` if the process has ever had other threads, and `hold_others(0)` after it. In between, all of them rest as in a pause: they come to a check-in, their calls are made again afterwards, and one that waits without a worker gets none. The thread that stands in for the child of a `vfork` counts too. The emulator takes its locks only after the first of these calls, because a thread that needs one could never rest. If two threads want to copy at once, one of them gets `-EINTR`, rests, and asks again.
- **Every waiting call must work when it is repeated.** What a call has to remember while it waits is in the `Thread` structure, never only on the stack: how much of a write is done, and when a timeout ends. Pausing and saving depend on this.

### vfork

`posix_spawn`, Go and Python start programs with `clone(CLONE_VM | CLONE_VFORK)`. This needs no copy:

1. The emulator saves the registers of the parent, and calls `vfork`. The kernel makes a child process and moves this thread to it.
2. The thread goes on as the child, with its own files and process number, in the parent's memory. It takes no signals.
3. On `execve` or `exit_group`, the kernel starts the child's program on another worker, or ends the child. The thread belongs to the parent again. The call returns the child's number as a positive result.
4. The emulator puts back the registers of the parent, with the child's number as the result of `clone`.

What follows from this:

- **Signals for the parent's thread wait** until it is the parent again. Signals for the child wait until it has a program of its own.
- **If somebody kills the child,** the thread comes in because of its flag. `take_signal` then fills in signal 0 and the child's number, and the thread is the parent again.
- **If somebody kills the parent,** it only ends after the child has let go of its thread. On Linux, it ends at once. Process 1 is the exception: it takes the child with it.
- **Threads only end in `check_in` and `take_signal`** if somebody else ends them, and never in another call. The parent's other threads can be in the middle of something, such as `fork`, for which the emulator takes all of its locks. The child still needs them.
- **The child cannot start threads** as long as it uses the parent's (`EAGAIN`). `fork` and another `vfork` work.

### Requests between processes

Debuggers and profilers look into other programs: with `/proc/PID/maps`, `auxv` and `mem`, with `process_vm_readv` and `process_vm_writev`. But a worker can only reach the memory of its own process, and only an emulator knows its memory map. So the kernel of the one who asks leaves a request with a thread of the other process, and sleeps until it is answered. See `kernel/babayaga/src/process/requests.rs`.

- **When:** in `check_in` and `take_signal`, where a pause could hold the thread as well. A thread that rests or whose process is stopped does it too, and rests again. A call that waits is made again after it, as after a pause.
- **Reading and writing** is done by the kernel alone. It looks at the emulator's byte for each page. As on Linux, `/proc/PID/mem` also changes what the program cannot write, and `process_vm_writev` does not. In one thing we differ: a page with `PROT_NONE` is as if nothing was mapped there.
- **Everything else** is for the emulator: `take_signal` fills in the signal -1, `take_request` says what it is, and `answer` ends it. After that, the emulator calls `take_signal` again.
- **Nobody waits for each other:** whoever sleeps answers requests for itself in the meantime. If its own emulator has to do that, or if it has to rest, it takes its own request back, and makes its call again later.
- **An open `/proc/PID/mem` ends with the program.** After `execve`, it is empty, because the next program can have more rights.
- **Who may:** as on Linux the same user, if the program has not said with `PR_SET_DUMPABLE` that nobody may, or whoever has `CAP_SYS_PTRACE`. It makes no difference who has started the program, as with 0 in `/proc/sys/kernel/yama/ptrace_scope`. Most PCs have 1 there, which only allows it for the program's parents: then nobody could attach a debugger from a second terminal without `sudo`.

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

- **A program that nobody debugs pays nothing for it.** Translated code knows nothing about debuggers. The kernel only looks when a thread comes in anyway.
- **A stopped thread** rests in `check_in` or `take_signal`, as in a pause, and answers what its debugger wants to know. `wait` returns the stop to the debugger.
- **A breakpoint is an instruction that the debugger writes into the code**, with `/proc/PID/mem` or `PTRACE_POKEDATA`. This is wish 1 from above: the emulator throws away the translations of these bytes before the debugger gets its answer. The next run translates the code again, with the breakpoint in it, and that ends in SIGTRAP. There are no breakpoints in hardware, so a debugger cannot stop when a variable changes, except by single steps.
- **Single steps:** `take_signal` adds 2, the emulator interprets one instruction, and calls `fault` with SIGTRAP.
- **New threads and children** get the same debugger if it has asked for that, and stop before their first instruction. As the child of a [vfork](#vfork) has no thread of its own, `vfork` then returns `ENOSYS`, and the emulator calls `fork` instead. The parent waits all the same until the child has its own program.
- **Who may:** like everybody who wants something from another process, see above. So `--cap-add SYS_PTRACE` is only needed for programs of other users, and nobody can reach another container. `personality(ADDR_NO_RANDOMIZE)`, which Docker refuses, works, because addresses are never random here.
- **Stops at calls,** for `strace`: `take_signal` adds 4, and the emulator calls `stop_at_call` before and after each call. Before a call, `pc` goes back to its instruction while the thread is stopped, so it can also be saved there. A call that only a pause interrupts does not count twice.
- **Code that a debugger has written to** counts as changeable from then on, because the interpreter for x86-64 keeps what it has decoded.
- **Differences:** the debugger is a process, and not a single thread of it. The registers of programs for wasm fail with `EIO`. `PTRACE_O_TRACEEXIT` says nothing about threads that SIGKILL ends, and an interrupted call always has ERESTARTSYS or EINTR as its result.

### Futex wait queues

The kernel maintains the futex wait queues. A private futex is known by its memory and address. One in the shared memory is known by its container and its place there, so different processes of a container find each other, and different containers never do. As in Linux, a call with `FUTEX_PRIVATE_FLAG` and one without it never find each other, also for the same address. `futex.rs` says why no wakeup gets lost.

### Shared memory

`mmap` with `MAP_SHARED` for anonymous memory, `memfd`, files in memory such as `/dev/shm`, and System V shared memory are in the shared memory of the container. Shared mappings of other files are too: the kernel reads them in, and writes them back on `msync`, on `munmap` and when the process ends.

- **`read` and `write` use the same bytes.** While a file is in the shared memory, both go there. Databases such as LMDB and bbolt can only read their mapping, change the file with `write`, and expect to see that at once.
- **A private copy is enough** if the mapping can only be read, the file's data is still that of an image (`FileSystem::is_from_image`), and nobody has it open for writing. If the process has no room for the copy, it gets the shared file after all: a Java server with a heap of 2 GB maps the 140 MB of a second Java. The C library maps its tables like that, and without this exception many programs would run in the slower shared mode. If somebody changes the file later, the copy stays as it is. Docker does the same, tested with overlayfs. For files that are not from an image, Docker shows later changes, no matter when the file was opened for writing. In one case we differ from Docker on purpose: a descriptor that was opened on a file of an image before the first change gives Docker's programs the old contents in every later mapping, although `read` returns the new ones. With us, a mapping that is made after the change has the new contents.
- **There are two copies** of the mapped part of a file: one in the shared memory, and one in the file system. A call that changes the file changes both. What a program stores in the memory only gets to the file system on `msync`, `fsync` and `sync`, when somebody looks for holes in the file, and when nobody maps that part any more. That includes the end of a process, no matter how it ends. Nobody notices a store, so the kernel finds changed pages by a sum over each of them: see `kernel/babayaga/src/shared_memory/files.rs`.
- **Two containers** that map the same file of a volume only see each other's changes after they were written back, and only in parts that they map after that. The same is true for the host.
- **A store can be lost** in one case: the browser ends a worker that does not answer, it was the last process of its container, and nobody has called `msync`. Then nobody is left who could read the shared memory.
- **Behind the end of a file** there are zeros in the memory, and Linux sends SIGBUS. What a program stores there never gets to the file.
- `mremap` makes the mapping of a file longer if the place behind it is free. The kernel keeps room there for as much as the file has, and at least 256 KB. It never moves shared memory, so otherwise the result is `ENOMEM`.
- **Nothing in it can move**, because all processes see it at the same address. An address that the program asks for only works if it is that one, or another name for it, see below.
- When the 1 GB is full, `mmap` and `shmget` return `ENOMEM`. A mapping that can only be read becomes a private copy instead, if nobody has the file open for writing. The kernel clears pages before it hands them out again, also after a restart of the container.
- `memory.size` can be too old in a thread that did not grow the memory itself. `memory.grow(0)` returns the right size, tested in Node and Chrome. The kernel asks for it before it says that an address does not exist.

Semaphores and message queues of System V are in the kernel. Like the segments, they belong to the container, and are gone when it ends. The limits are those of Linux, with two more: a container has at most 1,048,576 semaphores, and 64 MB in messages. `kernel/programs/calls/ipc.c` compares all of them with real Linux. A message queue of POSIX is a file in `/dev/mqueue`, and its messages are part of that file.

A process starts in **private mode**, where translated code does not know about the shared memory. The first shared mapping switches the whole process to **shared mode**: all tables are cleared, and new translations compare every address with `0xC000_0000`. That call only returns when no other thread of the process runs old code any more.

**The same memory twice:** a wasm memory has no second view, but on Linux, every mapping has addresses of its own. Programs rely on that: .NET writes code through one mapping, runs it in another one, and finds each of them again by its addresses. So if a process maps a part of a file again that it still has, or attaches the same block again, it gets **another name for the same place**: `n * 2^35 + place`, with the first `n` from 2 to 4095 that is free (`guest::named_place`, `linux::views`). Everything that a program does with such an address happens at the place: ordinary and atomic access, futexes, and arguments of calls. `munmap`, `mprotect` and `/proc/self/maps` know each mapping by itself.

- The first such name gets the process into **a mode of its own** (`memory_mode::NAMES`). There, the check that translated code always makes for an address ignores these bits. So this costs nearly nothing, and nothing at all in other processes. But in this process, a wrong address with such bits can reach another mapping of its own instead of being an error.
- **Code only runs in the first mapping.** Return addresses have to be in the mapping that the program knows. So a second mapping that is executable from the beginning gets the same address as the first one, and is one more use of it. The same happens if all names are taken. The emulator counts these uses, and `munmap` ends one of them. Until the last one ends, the program may do everything that any of them allowed.
- `MAP_FIXED` only works where the memory already is, by any of its names, and fails with `ENOMEM` everywhere else.

**Only what the process has mapped itself:** all processes of a container see the same shared memory through the window, also what only others have mapped. So for each place in the window, the table of pages says what any of the process's own mappings allows there, as for its own memory. The interpreter, translated code and the kernel look there before each access to shared memory. An address where the process has mapped nothing, or no longer, is `SIGSEGV`, and `EFAULT` in a call. Two mappings of one place with different rights share the larger ones.

Access to other memory pays nothing for this. A loop that only reads shared memory takes half as long again. In Postgres 17 with everything in its buffers, that was about 3 % for index lookups, updates and full scans.

`tests/guest/mapped_twice.c` compares this with real Linux, and `kernel/programs/calls/mapped.c` all kinds of mapped files.

## Baba Yaga kernel

[Baba Yaga](how-it-works/kernel.md) implements the process, file and socket operations that programs expect from an operating system. Each program worker uses its own instance of `babayaga.wasm` with access to the same kernel memory. This lets one process write to a pipe while another reads it, even when a third is waiting for disk access. See the [kernel implementation](../kernel/README.md#kernel-implementation) and the [Linux system call table](linux-calls.md).

### Container slots and namespaces

Each container has process IDs starting at 1, mounts, a host name and terminals. It has its own network stack by default. [Network sharing](#gossamer-virtual-network) lets containers use the same stack. A process belongs to one container throughout its lifetime. Signals, `wait`, `/proc` and process groups stay within that container.

The kernel has 64 container slots. To free a slot the kernel thread can evict a stopped container whose files are on disk. `start` reopens it from storage, as after a restart.

### Thread state during pauses

A process has any number of threads, up to 512 in the whole machine. Each has its own slot, kernel stack, blocked signals and pending signals. Each running thread occupies a worker. [Parked threads](#worker-and-memory-pools) can give theirs back. The open files belong to the process and have a lock.

**A pause interrupts every call that waits**, like a signal. The call returns `EINTR` to the emulator, which comes in, rests, and makes the call again if there was no signal. For wasm programs, the kernel does that by itself. The program must not notice, so there are two things that a call leaves behind when it returns `EINTR`:

- `Thread::deadline` is the time until which it waits.
- `Thread::progress` says how much it has done. The next attempt goes on from there. If a handler runs instead, this number becomes the result of the call, as on Linux.

Both are forgotten when a call has any other result, and when a handler begins. A call that would do something else after a signal than after a pause asks `attention::has_news` which one it was.

### Worker and memory pools

- The kernel thread keeps a pool. A process's main thread runs on the worker that belongs to its memory, so that instances and translated code can be reused.
- Idle workers sit in their event loop, so that they can receive memories by message.
- **A machine needs its server only for the start.** A page can be open for days, and meanwhile the server ends or gets another version. What starts later (workers for programs, files, images and translations, with their wasm) is fetched right after the start and kept as `blob:` addresses (`platform.takeAlong`). A worker inherits what its parent has. So `machine/build.ts` makes these scripts whole, without parts that they would have to fetch, and a new worker of that kind belongs into its list `LATE`. The worker for packs keeps its own address, because the cache of translations depends on that, so it starts with the machine. An extension has its files on the PC and does none of this.
  - **All of it is from one build.** `machine/build.ts` puts the digests of these files into the scripts that fetch them. If the server has another version by then, the file is refused, and the error says that the page has to be loaded again.
  - **A worker whose script does not arrive has not touched anything** (`NotLoaded`), so it does not end the machine. The pool asks for another one for 1.5 seconds. After that only this program ends, and the reason is the end of its output. The files worker starts again when somebody needs it. A worker that breaks later may have damaged the kernel's memory, and still ends everything.
  - This also happens without a server that ends: on a disk that had been full for a minute, Chrome sometimes did not deliver a script (seen three times in our tests).
- After a program ends, its worker clears the ranges that were in use. If they have more than 64 MB, it leaves them, and the kernel thread gives up the memory and the worker. V8 makes 256 MB writable at once and uses a few of them, and nobody can know which. To clear a page that was never touched, the browser has to give it RAM.
- Browsers free a shared memory when they collect garbage, but they do not see how large it is, so they do not collect. `platform.freeMemories` makes them do it, after memories were given up. In Chrome, it creates a buffer of 3 GB, and gives it back at once. V8 collects before it creates one of more than 2 GB, and Chrome gives it no RAM. On Linux that could be the last of the limit. So when the page is nearly full, it asks for 31 GB. Chrome creates none above 16 GB, and says so before it takes anything (`MaxGigaAllocationSize` in PartitionAlloc). But V8 collects several times before it gives up, and that takes longer.
  The files that the translator has read, and the code of a removed container, are shared memory as well, so those who give them up call it too.
- **On `pagehide`, the page wakes all workers** (`farewell.ts`), even on navigation. Chrome reuses the tab's process across reloads, with about 120 wasm memories. It forcibly ends workers in `Atomics.wait` after 2 s and can keep their memories until the tab closes. The same can happen if a parent exits before its workers. A few reloads with 40 programs could exhaust the pool. The page sets a shared word, the threads leave their workers as when restoring a moment, and the kernel thread ends the workers. The page waits up to 300 ms (60 to 70 ms in tests). The browser did not cache pages running a machine. File writes keep the same guarantees. See `tests/story/reloads.ts`.
- **If the browser refuses memory despite available room**, programs retry for up to 20 s and request garbage collection twice a second (`patience.ts`). The kernel, disk, files, images and engine do the same at startup. After 1 s, `waitsFor` shows the delay in the container row. On timeout, the program output or page explains what to do. Subsequent programs wait only 2 s until memory becomes available. A new container waits up to 5 s (`roomPatience`) before its first program if memory is still unavailable or Cauldron is full, in case another container stops. The row shows the wait and the reason if startup fails. See `tests/story/no-memory.ts`.
- **Chromium on Linux counts the full size of writable memories.** The page limit is 8 GB with up to 16 GB of RAM, 16 GB with up to 32 GB and 32 GB above that. macOS has no such limit. A memory never shrinks. The 4 GB default for idle memories (`maxIdleSize`) leaves room to reuse two 1.5 GB memories from a Go build. A detected limit caps the default at a quarter of that limit. The pool keeps the most recently used memories first and reuses one above 512 MB only for programs it ran before. After a refusal it discards all idle memories and makes no spares for 10 s. A worker that cannot grow its memory requests the same cleanup (`needs-memory`) and waits before reporting `ENOMEM`.
- **Everything that makes a memory larger goes through `Room.enlarge`** (`room.ts`), which counts, waits, and stops before the limit. Emulated programs call it through `host.enlarge`, and never use `memory.grow` themselves. `tests/story/memory-limit.ts` fills a browser, also with a smaller limit.
- **The pool keeps up to 16 idle memories by default.** Only the most recently used container can bring the total above eight by requesting spares. The [idle workload test](../tests/story/rest.ts) measures CPU use across 13 services and background jobs.
- For a new program, the kernel thread prefers an idle worker that ran the same program before.
- Memories and workers that nobody has used for 20 s go (`idleTime`): a build leaves up to 16 memories and as many other workers with the code of its compilers behind. Only a container that has started something in that time gets spare memories. If it has more than 64 MB of translated code by then, and nothing new has come for a minute, it starts with an empty library: that was a compiler. A server that still translates, such as one in Java, keeps its library, because its next threads need it.
- **A thread that waits for long gives its worker back**, because a worker takes about 10 MB, and most threads do nothing but wait. After 10 s in one of the calls that programs wait in (a futex, `epoll_wait`, `poll`, `nanosleep`, `wait4`, `sigsuspend`, and reading or accepting in a program with one thread), the call ends as if a signal had come in, and the emulator writes the state of the thread to memory. Then the thread is `Parked`. Whoever wakes it, asks for a worker for it, and that one makes the call again. The process keeps its memory. A thread that has worked a lot waits up to 2 minutes, because the next worker has to put its translated code in place again. See `parking.rs`. For tests, the machine has the option `patience`.
- **A process that rests for long sleeps** (`asleep.ts`): when none of its threads has a worker and it was never busy for more than a moment in the last minute, its memory goes. An nginx has five processes and Postgres ten, which do nothing most of the time, and each has 40 to 75 MB: its program and libraries, as they are in the files of the image, pages with zeros that an earlier program has used, and 2 to 4 MB of its own.
  - **What stays:** a copy of its own pages, and for the others, where they are in which file. The emulator says which mappings are from a file of the image and could never be written to (`file_parts`), and the kernel thread compares every page with the file before it counts. The files stay open meanwhile, so a program goes on as on Linux if somebody replaces or deletes them.
  - **Whoever wakes one of its threads** notices nothing. The pool asks for a new memory, and the worker of that thread puts everything back, as the thread, before it goes on. The other threads wait until that is done.
  - **It counts as before** in the number of memories, so there is always room to wake everybody at once.
  - **Many programs look around once a minute** and do nothing else for days, such as the plugins of Grafana and the helpers of Postgres. So a wakeup does not begin a new minute, unless the process was busy for more than 15 s, 10 of which its threads wait for more. One that sleeps for less than 20 s has to be quiet for twice as long before the next time, up to half an hour.
  - **Nobody sleeps** while another process keeps the memory anyway, because its worker made a copy of it for `fork`, or if one of its threads waits in a way that needs its worker (see `parking.rs`).
  - **What others have of it stays**, because it is not in its memory: shared memory, its locks on files, timers, open files and sockets, and what a debugger has set in the kernel. Whoever wants to look into its memory, such as a debugger or `/proc/PID/mem`, leaves a request, and that wakes it. A process that a debugger or SIGSTOP holds keeps its worker, so it does not sleep.
  - **WebAssembly can return cleared pages to the browser only by releasing the whole memory.** Vite can leave 100 MB cleared after startup and stay awake with one request per second. Every 30 s the pool checks the pages the emulator marks as cleared (`countWasted`, address 28). With at least 64 MB cleared, the pool waits for all threads to pause for half a second and leave their workers. It then moves the process to a fresh memory using the same steps as sleep and wake. A move can delay a keystroke or request (0.1 to 0.3 s with Vite), so each process moves at most once in ten minutes.
  - **A worker that keeps the memory of a process that has ended** gives its thread away in its next wait of more than 4 s (`ask_to_leave`). The worker that makes the copy for `fork` has the memory of the parent, so every server that npm or a shell has started kept up to 130 MB.
  - **If its memory does not come back**, the process ends as a whole, as if SIGKILL had hit it, and never goes on with a part. That can only be if the browser has no memory left, for more than a minute (`wakePatience`), or if a file of an image cannot be read. The log of the container says it, if it was the program of the container or of a `docker exec`: "Cauldron had to end this program. It has rested, and did not get its memory back". A child ends in silence, but its parent hears of it, so Postgres writes `terminated by signal 9` and starts again. A robust mutex in shared memory that it held stays locked: only the thread itself could mark it. The machine's option `losesSleepers` is for tests of this.
  - **Before the machine is saved or goes back**, the pause wakes everybody, and `allAwake` waits for that. For tests, the pool has the option `sleepAfter`. With `checkMoments`, each memory is compared with a complete copy when it is back.
- **A container that has translated nothing new for 5 minutes forgets its own library of translated code**, if that has more than 1 MB. The hot code of files is in the shared translations by then, so nearly everything in the library is there twice. Programs that run keep what they have. While somebody works in a container, there is always something new.
- A process's memory is only used again in the same container. The list of ranges to clear comes from the program, so it can be wrong.

### Memory isolation limits

**Processes in one container are kept apart against mistakes, but not against a program that attacks its own emulator. Containers, and the kernel, are kept apart against both.** The difference is only about memory that processes share (`MAP_SHARED`, `memfd`, `/dev/shm`, System V), such as the buffers of a database. The private memory of another process, its variables and its files are out of reach in both cases. So nothing that others in the container must not see belongs into shared memory. No program of Cauldron puts anything there.

A mistake is a wrong address. In shared memory, every access looks at all the pages that it touches, and gets a signal if one of them is not the process's own, as on Linux. An access can begin in the last bytes of the process's own page and end in that of another process. `guest/*/wrong_addresses` searches for the secret of another process in all these ways.

A program can change everything in its process's memory: also its emulator's data, its CPU state and the code that the emulator is about to compile. So a hostile program can do whatever its emulator can do, and nothing that comes from there can be trusted:

- **Calls:** the kernel checks every address and every number, no matter which part of the emulator they normally come from. That includes `cpu`, the ranges of `fork`, and addresses in the shared memory.
- **Shared memory:** it only reaches that of its own container, but there all of it, also what other processes share and it has never mapped, whichever user they belong to. It can read and change that, and it can clear flags, so a program can refuse to come in. The kernel then has its worker stopped.
- **Translated code:** a module from `jit.install` gets only the memories and functions that the program has anyway. It is used again only in the same container. What all containers share was made from the file itself, outside of all programs. A program only chooses which addresses are translated.
- **Memories:** what is left in a used memory never reaches another container.
- **JavaScript** in a worker keeps what it needs outside of these memories. It gets the number of the container from the kernel, never from the emulator.
- **Before `host.run`,** nobody can stop a worker. So nothing that it does until then may take longer because a program wants it to: it reads the program's file up to 512 MB, it copies the ranges of `fork` only if they are not larger than the memory, and a wasm program's start function has to wait.

Containers share the kernel, as in Docker. So a mistake in the kernel can open the way from one container to another, and into every file that the machine has.

### File readiness and polling

`poll`, `select` and epoll work with everything that has two functions, in the kernel trait `Special`:

- `poll()` says what is the case now, and does nothing else.
- `watchers()` returns the file's `Watchers`: the threads and epoll sets that want to know when that changes.

After every change, the file calls `watchers().notify(events)`, also if `poll` said the same before. If nobody waits, this costs one look at a number. With `Watchers::wait`, the file's own calls can wait as well, so it needs no other list of threads. See `watchers.rs` for why no wakeup gets lost.

An epoll set has an entry for each of its files. The entry is in the file's `Watchers`, and `notify` puts it on the list of the set's files that may be ready. So `epoll_wait` only looks at files where something happened, no matter how many others there are.

### File events with `inotify`

`inotify.rs` has two sources:

- **The file system** reports every change, whoever makes it: a program, the host, or another container with the same volume. The kernel calls `watch(node, number)`, and events with that number arrive at `file_system::report`.
- **The kernel** reports that a program opens, reads or closes a file. For that, an open file knows the directory and the name where the program found it.

The locks are taken in this order: the file system, the table of watches, the events of one inotify file. So nobody may call a file system while the table is locked. A watch that ends goes on a list, and the file system hears about it from the next call that holds no lock.

Two things differ from Linux. A change to a file with several names reaches the watchers of all its directories, where Linux only tells the directory that the program used. And after the last name of a file is gone, its directory hears nothing about further writes.

### Clocks and timers

- **`CLOCK_MONOTONIC` and `CLOCK_BOOTTIME`** are the host's clock 1 plus an offset in kernel memory. They begin at 100,000 seconds with the machine, because some programs cannot deal with a computer that has just started. After loading, `clock::go_on` sets the offset so that they continue. All deadlines are on this clock, see `clock.rs`.
- **`CLOCK_REALTIME`** follows the host's clock 0, which can jump. The kernel takes the digits below a millisecond from the other clock.
- **Processor time** is the time that a thread did not spend asleep in a call. JavaScript has no better answer. So it is right for an endless loop that never makes a call, and a call that does not sleep costs nothing extra. It begins when a worker gets the thread, and a process keeps its time in `execve`. It is too high while the PC has fewer free processors than threads that want to run, because the time that a thread waits for a processor counts as well.
- **Timers** for what no thread waits for, such as alarms and `timerfd`, are in one queue for the whole machine. The kernel thread runs them in `host.work`. A thread that waits with a timeout needs none.
- **Timers that send signals** (`setitimer`, `timer_create`) are in `alarms.rs`. One that repeats only goes on when the program has taken its last signal, so a program that does not get to run is not flooded.

### Terminals

A container has any number of terminals: `/dev/pts/0` and so on. Each is a pair. Programs use the slave. The master is the host, for `docker run -t` and `docker exec -t`, or a program that opened `/dev/ptmx`, such as `tmux`, `script` or `sshd`.

| File | What it does |
|---|---|
| `discipline.rs` | What happens to bytes on their way: editing a line, echo, `\n` to `\r\n`, Ctrl-C. Linux calls this N_TTY. It knows nothing about processes, files and locks |
| `terminal.rs` | The pairs, as `Special` files: waiting, `ioctl`, the size, which session and which process group a terminal belongs to, and what happens when somebody closes an end |
| `pts.rs`, `devices.rs` | `/dev/pts` and `/dev`, with what Docker gives a container |

- **For a run with `TERMINAL`**, `terminal::create_for_host(container, owner)` makes a terminal. `give_to(process, root)` opens it as the files 0 to 2 of the program. The functions behind `write_input`, `read_output`, `resize` and `close_run` are `input_from_host`, `output_for_host`, `resize` and `hang_up`. `is_abandoned` says that no program has it open any more.
- **Output waits for the reader.** 64 KB fit between a program and its reader. When that is full, programs sleep in `write` until half of it is free. The host gets `OUTPUT` when there is something new after it has read everything.
- **New terminals have the settings of a new one on Linux**, also in what may surprise: `iutf8` is off, as in Docker, until somebody turns it on.
- **Locks:** first a container's list of terminals, then one terminal, then its watchers. The process table is never locked together with them.

### /proc, /sys and limits

Nobody stores these files. Each one is a line in a table: a path, permissions, and a function that writes the text. `generated.rs` makes a file system of such tables. They are in `proc/` and `sys/`, and `process/look.rs` has what one process can learn about another.

- **One text for each open file.** It is made when a program begins to read, so what it reads in small pieces fits together.
- **Links that open the real thing:** `/proc/PID/fd/N`, `exe`, `cwd` and `root` lead to the open file itself, even if it was deleted. `/dev/stdout` depends on that. The kernel remembers in which directory and under which name somebody opened a file. If it has a new name in the same directory, the link shows that. Elsewhere, it counts as deleted.
- **What is real:** processes, threads, run time, open files, signals, users, mounts, sockets, routes, network traffic, and everything that somebody can change in `/proc/sys`. All run time counts as user time.
- **What only has the right format:** files about hardware and about the inside of Linux, such as `/proc/interrupts`, `/proc/vmstat` and `/proc/softirqs`. Their numbers are 0. Programs see 4 processors, whatever the PC has.
- **What the emulator answers:** `maps`, `smaps`, `smaps_rollup` and `auxv` of the process itself. For others, `maps` is empty.
- **As in Docker,** programs cannot change `/proc/sys` and `/sys`, and `/proc/kcore`, `/sys/firmware` and a few others are hidden. The network's settings begin with the values that Docker gives a container.
- **Container limits** come from `host.set_limit`. Programs see them under `/sys/fs/cgroup`. The kernel enforces `pids.max` on new threads and `cpuset.cpus` on processor affinity. A container over its own memory limit can lose a process.
- **Machine limits** apply to all containers together. The processor budget leaves the four processor numbers and existing affinities intact. At a check-in, a thread waits for excess processor time to pass, after handling signals and pauses. Native wasm programs can wait only at the end of kernel calls. An uninterrupted wasm loop has no check-in.

### File storage and write durability

A container's root is `StoredFiles` over `ImageFs` from `images/`, inside the kernel. A volume is `StoredFiles` with nothing below it, mounted in as many containers as want it. Both read and write named stores.

For a read, the kernel checks the page cache before it queues any disk work. The disk worker opens stores in the browser's origin private file system (OPFS) or in a directory under Node.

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

**Write durability.** A write can reach browser storage before it reaches the physical disk. [The kernel](../kernel/babayaga/src/storage.rs) normally schedules these steps after 50 ms and 5 s respectively. Busy or full disks and write errors can delay or prevent completion. The table applies to disk-backed files.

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
  - **A power cut in the first half minute after the first visit can still lose everything.** The page cannot force the browser to write its list of sites with files. In Chrome 159 on a Mac, 11 of 20 cuts at 16 to 24 s lost all data. All data survived 8 of 8 cuts at 30 to 70 s.
  - **Damage to cached application files can leave a blank page or an unreadable engine** (`Response body loading was aborted`) even when user data survives. `loadFilesAgain` in `editor/web/index.html` requests `/fresh-files` to clear cached copies and reloads at most once a minute. Other web servers need this endpoint too. See the [local server documentation](../server/README.md) and `tests/story/broken-files.ts`.
- **`Machine.writeFile`** replaces a file's contents in one step, including through hard links. The files worker collects up to 256 KiB at a time. It writes larger saves to a file without a name, then transfers its blocks to the original in one journal record. Both versions need room until then. If the stream breaks or the disk fills up during the transfer, the original stays. A new file gets its name only when complete.
  - The worker checks the path just before replacing the contents and again after flushing them. If the flush or the last check fails, the call reports an error even though the file may already have its new contents.
  - **The engine's file API** collects whole chunks until it has at least 4 MiB or the stream ends, then calls `Machine.writeFile`. To create a file with permissions other than `0644`, it first creates an empty file with those permissions. If the upload fails, that empty file can remain.
- **The disk worker must never wait for somebody who may wait for the disk.** So it stays away from mounts, paths and processes, and works on requests while it wants a lock.
- **Memory instead of the disk:** with the option `containersInMemory`, what containers change is only in the page cache's memory. Volumes stay on the disk.

`machine/src/disk.ts` is the kernel thread's side, `disk-worker.ts` the worker, and `stored-files.ts` mounts everything for a container:

- **`create`** opens the container's files on top of the image, and adds what Docker adds to each container: `/dev`, `/proc`, `/etc/hosts`, `/.dockerenv` and so on. They belong to neither the image nor `docker diff`.
- **Every start mounts anew:** `/dev`, `/proc`, `/sys`, then the mounts of `ContainerSpec` with those inside of others last, then the files that the engine provides. So the files of a `tmpfs` are gone after a stop, and errors about a volume's part come from `start`, as in Docker.
- **An empty volume gets what the image has at that place,** with the same owners, permissions and times as in Docker. With a subpath, the part is filled.
- **Volumes are mounted by each start,** not by `create`, as in Docker. Until then, the container does not even have a directory for them.
- A container that the machine does not know yet, because the page was loaded again, is opened by `start`.
- **`listen`** opens a socket whose server is outside of the container, such as a debugger in the page: at a path, or on a port of 127.0.0.1. Such a port does not open on the PC, because no program of the container is behind it. It ends with the container, and is not part of a saved moment, because nobody may be there any more when somebody goes back to it.
- **`mount` and `unmount`** change the mounts of a container that runs. Its programs see that with their next call, and the views of the files worker with the next method. The place stays as an empty directory or file, as in Docker. The next `start` mounts what its `ContainerSpec` says, so whoever calls `mount` also adds it there.
- **An image can be mounted like a volume,** always read-only: `{ type: 'image' }`. It has no layer of its own, so ten containers with the same image mounted share one set of files in the kernel.
- **`copyFiles`** gives a new volume the files that another one has at this moment, or a new container those of another one from the same image. Programs go on using the original meanwhile. The copy is as if the machine had stopped at that moment, so a file that was only half written is half there. The disk worker makes everything safe, begins a [moment](saving.md#disk) that nobody else knows, and copies the stores as they were then. If the machine goes back before the copy is complete, `copyFiles` fails and nothing of it stays. `store-copy.ts` has the details.

#### File damage and recovery

**Volumes of Cauldron itself can be encrypted,** such as `.host` with the person's files: `sealVolume(name, key)`, only for names that begin with a dot. `machine/src/sealed-stores.ts` does it between the disk worker and the browser, with AES-XTS. The kernel, its page cache and the containers notice nothing. On the disk, the stores then begin with `sealed-`. A change of this copies the volume, and can be interrupted at any moment. After each start, an encrypted volume cannot be opened until `sealVolume` was called with its key. See [Local credential protection](logins.md#local-credential-protection).

Cauldron checks the file system when opening it. If the records are inconsistent, `start` fails with kind `damaged`. The runtime operation `rescueVolume(from, to)` copies readable data to a new volume, or repairs the original in place if both names match. `rescueContainer(id)` repairs a container's writable layer.

**What counts as damage.** After an interrupted write, the journal can end with an incomplete record. The normal five-second sync interval helps distinguish a recent interruption from older damage. If valid changes extend more than a minute beyond an unreadable record, the worker treats the gap as damage. It does the same for missing data written more than a minute before the last change. This prevents a single bad record from hiding every later change. Each snapshot records the time of its newest change to distinguish older records from newer ones.

**Repair order.** The repair uses the first method that works.

1. **Everything.** The index has the newest snapshot with its changes, and the row of changes from before it. That row ends exactly where the snapshot begins, so it leads around a damaged snapshot.
2. **The last state in which everything fits together,** as all files were at that moment. If there are newer changes behind the damage, they follow as far as they fit.
3. **What is left.** Damaged records are left out, files without a name are in `lost+found`, and of two files that claim the same block, only one keeps it.

**What people see.** Whoever gets files back has to know which ones are not right. `Rescued` names them: `incomplete` ones have zeros where data is gone, and of `missing` ones only the name was left. `uncertain` ones can have lost a change: a damaged record was about them, their changes were right before or right after it, or they have a hole and were changed when something is missing. Some changes leave no trace at all, for example the only one of a file in a record that is gone. So `gaps` says between which times something is missing, and how many new files at most were made then. The engine puts this into the label `cauldron.rescued` in words, and all names and times into `cauldron.rescued.names`. The page of the volume or container shows both, and a notification says it at once.

The [**Repair and Start** button](../desktop/src/views/containers/row-below.tsx) tries to start the container after a successful repair. The command and API below only repair the data. Start the container separately with `docker start CONTAINER` or `POST /containers/CONTAINER/start` after checking the repair report.

| Damaged resource | Recovery | What remains |
|---|---|---|
| Volume | Choose **Repair and Start**, or run `docker volume create --opt rescue=NAME NAME` to repair in place. Using a different destination name creates a separate recovered volume. | In-place repair saves the damaged original as `NAME-damaged`, adding a number if needed. A separate recovery leaves the original under its existing name. |
| Container's writable layer | Choose **Repair and Start**, or send `POST /cauldron/v1/containers/NAME/repair` for the stopped container. | No copy of the damaged layer remains. Its image and volumes are unaffected. |
| An image: a store is shorter than it should be | Nothing. Its index is made again from its layers. A layer that is too short is downloaded again when Cauldron starts, or else before a container needs it, also for images that were built here on top of it. A layer that no registry has stays damaged, and only the files in it cannot be read. A registry that wants a login needs a `docker pull` | Containers keep their own files |
| The engine's list of containers and volumes | Nothing. A damaged line only costs what it says. Volumes that are not on the list any more are found again by their stores, and belong to the project whose containers use them | A container whose line is damaged is gone from the list. `docker compose up` makes it again, but without what it has changed in its own files |

**Not noticed** is damage in the contents of files, because they have no checksums, and damage in what was written in the last minute before the end, because a power cut looks the same. A wrong bit in a layer of an image is not noticed either, only if a part is missing.

`images/crates/wci-files/src/stored/rescue.rs` does the repair, and `walk.rs` looks for records behind damage. `images/crates/wci-images/tests/rescue.rs` damages volumes and containers in thousands of ways, and also makes sure that files that are fine are never called damaged. `tests/story/damage.ts` does all of it in the page.

#### Disk usage and limits

**The disk follows host capacity by default.** Its size is current use plus the room measured by the disk worker. Set a limit in [Space](using/saving.md#checking-free-space) or [Settings](using/settings.md#limiting-resources). Clear it in Settings. See [Disk capacity and limits](docker-api.md#disk-capacity-and-limits).

- **It counts blocks in use,** and not how long the files of the browser are. So deleting makes room at once. `Budget` in `images/crates/wci-files/src/budget.rs` has one number for all containers and volumes that are open. A `write` takes its blocks there, before the program goes on. Small writes wait in the journal; they are counted as soon as they arrive, so the disk cannot be full for something that was accepted.
- **Everything else counts by the length of its files:** images, build steps and moments. The disk worker measures that (`#share` in `machine/src/disk-worker.ts`).
- **Containers and volumes that are not open** are longer than what is in them, because free places only go back to the browser bit by bit. So the disk worker remembers what was in use, also between visits (`used.json`). If a file has another length than it says, for example after a sudden end, all of it counts until somebody opens it.
- **Pulls and builds do not go through the kernel.** They take their room from a number that they share with the disk worker (`machine/src/shared-room.ts`), and it brings both together with every write. What programs have written into memory only counts for pulls a moment later, so both together can take a little more than there is.
- **Translated programs go first.** They come back on their own. With less than 1 GB left, all of them are deleted, and no new ones are kept.
- **Then the past goes.** With less than 500 MB left, a write that would have to keep old contents for a [moment](saving.md#disk) gives up all moments instead.
- **A limit stays across restarts.** `disk.json` records a chosen size with `configured: true`. Clearing it removes just this file. Without `configured: true`, [`readSize`](../machine/src/disk-size.ts) treats a size of 60 GB or a limit raised from 60 GB as automatic, even if someone chose 60 GB explicitly. Other valid sizes stay in force.
- **Setting a limit needs a fresh measurement.** If measuring fails after a change, the new limit stays in force with no reported free space. The worker checks again for deleted files. If that check fails too, the kernel reserves the full limit until the next successful measurement.
- **Limits stay outside moments.** When restoring a [moment](saving.md#moments) or resuming a [checkpoint](saving.md#suspend-and-resume), the runtime waits for the disk worker to install the current budget before letting guest workers run. If measurement fails after restoring a moment, the disk worker logs the error and allows no growth until it can measure again.
- **The room of the browser still counts.** If it would take less than what is left of the size, `df` and `free` say that. A private window only has what the browser gives it.

A browser gives a page a certain amount of space, and says nothing before it is used up. `navigator.storage.estimate()` does not help. In Chrome, its quota is always what is in use and 10.7 GB more. In Brave, it is always 2.1 GB, also with 3.5 GB in use. After a start, both say that nothing is in use until somebody writes. It also counts wrongly: 2.22 GB for files of 2.01 GB, and that stays after a reload. So the disk worker adds up the files itself.

- **How much the browser would take:** the disk worker makes a file as large as it can, for some milliseconds, and leaves a part for others who write at the same time. It does this every 10 seconds while somebody follows `live`. `LivePicture.space` has the result, and so has `df`.
- **Space measurement runs outside the disk worker's queue.** Scanning all files can take seconds on a busy disk or with many files, blocking container creation and removal if queued. Only the results enter the queue. One scan runs at a time, and requests during it share the next scan. The kernel counts changes between scans. See `tests/story/waiting.ts`.
- **The disk worker handles queued operations in order.** After 3 s, `LivePicture.waitsFor` reports what the disk is doing. The row of a container being removed shows it, and `docker` writes it to standard error while waiting. See `tests/story/busy-disk.ts`.
- **What it does not say:** this is the browser's limit, and not how full the disk is. On a Mac, Chrome allows 60 % of the whole disk, also if something else has filled it, because a long file takes no room there before somebody writes to it. A page has no way to see that. An optional limit can reserve room for other uses.
- **When the disk itself is full,** the browser still lets files grow, and then refuses what is written into them. By then the kernel has told the program that there is room. So the disk worker keeps a file `reserve` of 64 MB, which is really written. With the first write that the disk refuses, it deletes that file for what programs have already written, and no store grows any more: programs get `ENOSPC` at once. The page says that the disk is full, until the reserve can be written again (`isDiskFull`). It cannot warn earlier. The reserve can be too small if much was written in the last seconds; then `fsync` reports it.
- **`fsync` retries before reporting `ENOSPC`.** Postgres can stop on a flush error. On a Mac, a flush can fail with tens of MB still free and succeed a fraction of a second later. The data remains available to flush. Unless the disk is known to be full, the disk worker retries for up to a second. Then only the caller waits, retrying up to 100 times at 200 ms intervals. The browser reports only `flush failed`, so disk faults can also appear as `ENOSPC`.
- **A full disk can make files disappear.** If the browser cannot write its list of sites every 30 s, opening the folder can fail with `InvalidStateError`. Open files still work. With persistent storage, the files reappear when space returns. Without it, Brave and sometimes Chrome have deleted them. Stores stay open until the folder returns, delaying the release of space to the browser. See `tests/story/full-disk.ts --long`.
- **Low space warning.** The editor warns when free space falls below 5% of the disk or 2 GB, whichever is larger. For disks smaller than 8 GB, the threshold is a quarter of the disk. The status bar shows the remaining space. **Free Space** opens [Space](using/saving.md#checking-free-space). Review the selected items before removing anything. See [warning thresholds](../extension/container-tools/src/room-words.ts) and [status bar updates](../extension/container-tools/src/room.ts).
- **What takes it:** `stored()` has what is in use in each container and volume, and the length of all images and layers. Together with the engine's own files, that is `used`. `size` and `volumeSize` only count what is in the files, as Docker does.
- **When it is full,** a program gets `ENOSPC`, as on any full disk. What it has saved already stays, and a file that is replaced keeps its old contents.
- **After files are deleted,** the browser gets the room back with the next sync, if there are at least 32 MB. A store can only become shorter at its end, so what is there moves into the free places before it, up to 8 MB in each sync. Such a copy is safe before the index mentions it. Chrome counts the room of a file until it is closed, so the disk worker then opens the store again (`renew` in `machine/src/stores.ts`).
- **A moment of the machine** keeps what was deleted after it. See [Disk history](saving.md#disk).

`tests/story/disk-size.ts` and `room.ts` try this in the page, and `full-disk.ts` with a small disk that something else fills (on a Mac only).

#### Engine access to container and volume files

`docker cp`, `export`, `diff`, `commit`, `COPY` in a Dockerfile and the editor use files without any program, whether or not the container runs. This can take long and wait for the disk, so it has a worker of its own, the **files worker**. The kernel thread starts it when somebody needs it for the first time.

- **A view** shows what such a method can see: a container's files with its volumes and what the engine provided for the last start, or the files of a volume. It is a tree of mounts of its own, so it depends neither on the kernel knowing the container, nor on its running. As in Docker, it does not have `/proc`, `/dev` and `tmpfs` mounts of a container that runs.
- `Machine` asks the kernel thread for a view, which opens the stores for it, and then calls the files worker directly. Stores open one request after the other, because nothing may delete them in the meantime. Those who want the same files while another request waits get their views together with it: a debugger or a compiler asks for hundreds of files at once. Archives do not pass through the kernel thread. Every method closes the view when it is done, and streams do so at their end.
- **When a container or a volume is removed,** its views close first, and whoever still reads or writes an archive gets an error. When the mounts of a container change, only those who follow its files get one, because they have to look at everything again.
- **After a restart** nobody knows the containers from before, but the engine still wants their files. `container-<id>.json` says which image and which mounts a container has.
- **Following changes:** the editor wants to know in which directories something changes, whoever does that. `followers.rs` has a list of directories for each view that is followed. A file system says when a name in a directory is new, gone or moved, and an open file says that somebody writes to it, because it knows the directory where it was found. The files worker looks at the list every 150 ms, and only turns directories into paths then. If nobody follows, a write costs one more look at a number. What a program stores in a mapped file is not noted.
- `editFiles` tells the editor which name, if any, contains a mount. It looks at the view’s mounts without walking the folder’s contents or following a final link. The editor can ask to remove, move to a free name or exchange two names if clear. The check and that action use one view. A later step opens a new view and checks again.
- `kernel/babayaga/src/file_service` does the work, with `images/crates/wci-tar` for the archives. `machine/src/file-service.ts` is the kernel thread's side, and `files-worker.ts` the worker.

#### Disk store layout

All stores of a machine are in one folder: a folder in OPFS, or an ordinary one in Node. The name of a store is the name of its file.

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

- **To open a container's files,** the kernel reads `image-<id>.index`, with the ID from `ContainerSpec.image`. `Tree::layers` then names the layers whose `.tar` is needed.
- **Stores of images never change.** The image store writes them itself, with workers of its own, before anybody else knows their names. So the disk worker only has to open them for reading, and moments do not contain them.
- **An image is only removed when no container uses it.** Whoever has its stores open closes them when the last container that uses the image is gone, because a browser does not delete a file that is open.
- When the image store opens, it deletes every `layer-` and `image-` store that is not in its list. It never touches other stores.
- **If a newer Cauldron has written the list,** the image store does not open, and changes nothing. If both versions of the list are damaged, it makes a new one from the configs of the images. They have no names then, but containers still find them.
- **Without its `.index`, a `.data` store of a container or volume means nothing.** So the index is the first one to be deleted, and the last one to get its name when files are copied. When the disk worker starts, it deletes what has no index. Otherwise, somebody who closes the tab in the middle of `docker volume rm` could never use this name again.
- **A removed container can still have an open file in another container.** While that lasts, the disk worker writes a one-byte `container-<id>.removed` mark and leaves `.index` and `.data` open until the kernel closes both and asks to delete them; if the tab closes first, the next start deletes all four files, `.removed` last.
- **Cauldron limits each store in a private window to 1 GB.** Chromium keeps private files in the browser process. Growing one file beyond 1 GB ended the whole browser in Chrome and Brave 159 on macOS. Splitting stores into smaller files would avoid this limit (#197).
  - `machine/src/images/files-in-memory.ts` writes a small file. Only a changed timestamp, an unreadable previous `File` and a measurable flush together indicate `disk`. Otherwise a larger store gets `ENOSPC`, and the machine skips both the file growth probe for free space and the reserve. [`GET /cauldron/v1/machine`](docker-api.md#runtime-statistics) returns `space: null` before the first measurement. Each measured `space` object includes `place`. If the signs disagree, `space.place` is `unsure` and the page warns. The [client accepts missing fields](docker-api.md#disk-capacity-and-limits) for compatibility with older responses. Only macOS was tested. Late timestamps on Windows or Linux could limit ordinary windows too. The page asks for reports of this. See `tests/story/private.ts`.
- **The browser can delete all stores of an open page while containers run.** Persistent storage (`navigator.storage.persist()`) prevents eviction. Chrome checks 5 minutes after startup and every 30 minutes thereafter. Below 2 GB free (10 % on disks below 20 GB), it evicts the least recently used sites until enough space is free. It skips eviction if all sites together occupy less than half the shortfall, so small tests can miss it. See Chromium's `quota_temporary_storage_evictor.cc` and `tests/story/low-disk.ts`. The threshold was tested in Chrome 159 on a 6 GB disk.
  - Chrome and Brave grant persistence without prompting for bookmarked pages or pages allowed to show notifications. They notice new bookmarks on the next request. `editor/web/keep-data.ts` repeats the request until granted. The grant survives restarts. Other pages that start a machine must request persistence too. Extensions need `unlimitedStorage` to prevent eviction.
  - Outside private windows, the status bar suggests a bookmark when `space.isKept` is false and usage exceeds 250 MB. `navigator.storage.estimate()` cannot show how full the disk is. Only a page served locally checks for low space, at most once a minute (`server/free-space.ts`). A remote server may use another disk. Below 1.5 times Chrome's threshold the bookmark turns yellow and the page warns once (`isDeletionNear` in `extension/container-tools/src/room-words.ts`). Use [Backup and restore](saving.md#backup-and-restore) for a separate copy.
- **If the browser has deleted everything while the page is open,** nothing fails by itself: files that are open can still be read and written, and a flush says that all is well. But all of it is gone when they are closed. So whoever has files open looks every second whether the folder is still there (`machine/src/deleted-files.ts`). If not, `space.deletion` says so, `fsync` gets `EIO`, and stores stay open even when their containers end.
  - **Such a file must not be closed while there is no file of its name.** In Chrome and Brave 159, closing it never returns, and the browser keeps the name locked until all of its windows are closed, also when the page is long gone. Cauldron could not start until then. The reason is in Chromium's `CleanupAccessHandleCapacityAllocationImpl`: it asks for the length of the file, and forgets everything else if there is none. So the same module makes empty files with the names of those that are open, and a mark `deleted`. The next start deletes all of that before it opens anything. If the page is closed in the second before anybody has noticed, only quitting the browser helps, and the page says so.
  - **Saving again:** `saveAgain` of the machine writes everything that is open to new files with the same names, while the kernel waits. The engine's own list, the images of these containers and Cauldron's own images follow (`core/web/worker.ts`). If there is no room for all of it, nothing changes, and it can be tried again. The key for the logins goes back as well, so they can be read. The index of an image is made again from its layers. Gone are volumes that no container has mounted, the files of containers that were off, all other images, and what VS Code remembers.
  - **Who wants that:** browsers leave `localStorage` alone when they make room. If it is still there, `extension/container-tools/src/room.ts` saves at once, and says what. If it is gone as well, somebody has deleted the data in the browser's settings, and may want exactly that. Then it only asks.
  - **At the next start,** `wasDeleted` in `editor/web/keep-data.ts` notices in the same way that the folder is gone, and the page says why Cauldron is empty. It offers to put back a file with everything.
  - `tests/story/deleted.ts` tries all of this.

#### Image storage and registry access

`machine/src/images.ts` implements `ImageStoreHost`:

```ts
const store = await openImageStore({ folder, registries: { proxy: '/registry/' }, published: (port) => machine.connectToPort(port) });
```

- **`folder`** is the one with the machine's stores. Only one image store can have it open.
- **It works on any thread,** also in Node. Downloading, unpacking and checking happen in workers that it starts itself. They end when there was nothing to do for 10 seconds.
- **An extension and Node ask registries themselves.** Registries do not let web pages read their answers, so a page goes through its own server: `proxy` stands in front of `HOST/v2/…`. That is `/registry/` without this option, and `server/` answers there. `mirrors` has other addresses, which are asked first: `{ 'docker.io': 'http://127.0.0.1:5001' }`.
- **The [Pages build](../tools/pages/README.md)** marks the proxy as unavailable with `cauldron-static:/registry/`. The store rejects external registry operations before making a request. Bundled images and registries published by containers still work.
- **A page needs** `images.js`, `images/worker.js` and `images.wasm` from `machine/dist`. The wasm module comes from `images/crates/web`.
- **A layer is ready when it has arrived:** it is unpacked, checked and written while it is downloaded. The list of images only has complete ones, whenever the browser stops.
- **Layers without an image** stay for a day, so that the next attempt can use what an interrupted pull has left. Without any room on the disk, they go at once.
- **Images that come from elsewhere,** as in `docker load`, `import`, `commit` and `build`, take three calls: `addLayer` with an archive of the files, `addImage` with the config, and `tag`. A layer waits for its image until the store closes.
- **Images that come with the page** are in the option `own`, by their full names. A pull takes them from the page, and never asks a registry for them. The engine does that for the [terminal](../cli/terminal) whenever it starts.
- **`look`** asks a registry for the config of an image, which is a few kilobytes, and says how much a pull would download. `docker build --check` needs that while somebody writes a Dockerfile, and the page needs the ports of an image before somebody runs it. The store does not keep the image. It remembers the manifest for ten minutes, so that the pull after a look does not count twice for the limit of Docker Hub.
- **`push`** only uploads what is missing. For every layer, the store remembers in which forms and repositories registries have it. If the registry has none of them, and cannot take one over from another repository, the layer is compressed again. In a page, this goes through `proxy` too.
- **`checkLogin`** is for `docker login`, which keeps a password only if the registry accepts it. Some registries return a token that replaces the password from then on (`identityToken`). `pull` and `push` take it as `identitytoken` in the login. An error has the kind `denied` if the registry does not take the login. The same kind from `pull` and `push` means that it wants one, or that it does not say whether there is such an image: the engine then looks for a login, and tries again. `pull` asks the registry also for an image that is there already, even by its digest, because not everybody here may have it.
- **`search`** asks `HOST/v1/search`, which few registries have. Docker Hub has it at `index.docker.io`. In a page, this goes through `proxy` too, and never with a login.
- **Neither `push`, `checkLogin` nor `search` ever asks a mirror,** because that could accept everything, and only knows what somebody has pulled.

### Gossamer virtual network

[Gossamer](how-it-works/network.md#gossamer) connects containers on their configured networks. The kernel handles traffic between containers. The runtime handles the gateway and published ports.

- Sockets between programs on the same machine are pairs of buffers in the kernel. Nothing becomes a packet.
- A container has a loopback address and one address in each of its networks. The kernel knows which address belongs to which container in which network.
- With `--network container:NAME`, several containers have one network. So addresses, ports and sockets belong to a `Stack` of their own in the kernel, like a network namespace in Linux, and a container only points to one (`gossamer/stack.rs`). If the container that has the addresses ends, the others keep loopback, as in Docker. When it starts again, they get the addresses back, which Docker does not do.
- `127.0.0.11:53` answers name lookups, as in Docker. JavaScript answers, because it knows the names.
- Connections to the outside, and from published ports, have JavaScript at the other end. A Unix socket can have it too, such as `/var/run/docker.sock`. See `machine/src/gossamer.ts` for JavaScript and [Gossamer host interface](#gossamer-host-interface) for the kernel calls.

- The kernel counts traffic on each connection and each container network for [live process and network statistics](#live-process-and-network-statistics).
- One thing differs from Linux on purpose: a connection that has ended leaves nothing behind. Linux remembers the side that closed it first for a minute, and until then, `bind` to this port fails without `SO_REUSEADDR`. Here, a server can start again at once.

Where a program's packets and connections go depends only on the address:

| Address | Goes to |
|---|---|
| Loopback, `0.0.0.0`, `::` and the container's own addresses | The container itself. In a container that somebody works in, `127.0.0.1` and `::1` go to JavaScript for [`localhost` port forwarding](networking.md#ports) if nobody listens there |
| `127.0.0.11`, port 53 | JavaScript, as a name lookup |
| In one of its networks | The container with this address. Without one, TCP fails with `EHOSTUNREACH`, and a packet is lost |
| Broadcast | Every socket in the network with this port |
| Multicast | The same, in containers where a socket has joined the group |
| The gateway, and everything else | JavaScript. Without a gateway, `ENETUNREACH` |

What JavaScript does with it is in `machine/src`, and runs in the kernel thread. `network.ts` puts these parts together:

| File | |
|---|---|
| `outside.ts` | `Gateway` handles [connection routing](networking.md#connection-routing) |
| `open-ports.ts` | Tracks [ports into containers](networking.md#ports), including published ports, all listening ports in a container opened for development and individual ports opened on request |
| `dns.ts` | The name server |
| `way-out.ts` | The interface to real networks. `way-out-bridge.ts` is cauldron-bridge, and `way-out-node.ts` has the PC's own sockets, which only exist in Node |
| `previews.ts` | Sends the requests of [previews](../preview/README.md) to published ports |
| `tool-settings.ts` | The environment variables that lead git, npm and pip to Scry. They are added when a program starts |

`download.ts` fetches files for `ADD https://…` in Dockerfiles. No container has a part in that, so it checks the addresses itself.

The page takes part through `Machine`:

- **`useBridge(address)`** turns cauldron-bridge on, and `useBridge(null)` off. Containers do not have to start again, because the gateway looks for the way out anew for each connection. `onBridge` says whether the bridge answers, and if not, why.
- **`asksForPorts`** in a `ContainerSpec` is for containers of projects. Before a program there reaches a port that another container publishes, the machine asks the engine, as a client that comes from the machine itself (`to: 'signIn'`): `POST /cauldron/v1/access/port`. The answer can take minutes, because the engine may have to ask the person, and the machine hangs up when the program does. Without a yes, the program gets `ECONNREFUSED`.
- **`onRefused`** reports each failure to publish a port. For repeated requests from a program to the same address, the same refusal comes once a minute at most.
- **`onOpenPorts`** gives the TCP ports that lead into containers, then a separate list of current TCP and UDP publication failures. **`servePreview`** takes the channel of a preview. `PreviewHost` in `preview/host.ts` uses only the TCP list.
- **`Gateway.names` has to be saved with a machine.** Without cauldron-bridge, a program gets a placeholder as the address of a name, and only this list says which name that was.

### Live process and network statistics

`machine/src/live.ts` reports on all containers. It provides `processes(container)` for `docker top`, `usage(container)` for `docker stats` and `live(after)` for [runtime statistics](docker-api.md#runtime-statistics). The kernel supplies these numbers through its [process and usage exports](#process-and-usage-exports).

- **All processes of a list are from the same moment,** and the events that come with it end at exactly that moment. So every process that is new in a list has its `fork` in the events, and every one that has ended since the list before has its `exit` there.
- **Events and ended connections cost nothing while nobody looks.** The first call of `live` makes the kernel take note. 15 seconds after the last one, it stops. What was noted has a number, so several readers do not disturb each other, and each one asks for what came after the last number that it has seen.
- **Nothing gets lost quietly.** One answer has at most the latest 1,000 events and the latest 1,000 ended connections. The kernel keeps 1 MB of events, which is more than 10,000. `missed` says how many a reader did not get.
- **Commands** come from the stack of the program, by the rules of Linux: a program can write a title over its arguments. nginx and PostgreSQL do that, and `ps` shows it.
- **A port belongs to the process with the lowest number** that has the socket open. For a server with workers, that is the main process. The connections say which worker has accepted them.
- **What carries a connection** to the outside or from there is something that only the `Gateway` knows. It says so when it takes a connection, and when it opens one. The kernel keeps it with the connection.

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

`host.boot() -> 0` prepares the kernel, once. After that, the kernel thread repeats this: `host.answer()` returns the reasons since the last time, and empties them. Do what they ask for. Then wait with `Atomics.waitAsync` until the word at the address `host.doorbell()` is not 0, but at most as long as `host.work()` said.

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

| Export | |
|---|---|
| `create_container() -> number` | An empty container. Numbers go from 1 to 64 |
| `set_names(container, text, host length, domain length)` | The host name, directly followed by the domain name |
| `mount_memory(container, path, length, permissions, owner, group, flags, size f64)` | A new file system in memory. The first mount is the container's `/`. The directory for all others has to exist. `flags` are 1 read-only, 2 `nosuid`, 4 `nodev` and 8 `noexec`. `size` is in bytes, and 0 means the default. Both can be left out |
| `mount_devices(container, shared size f64)` | `/proc`, `/dev` and `/sys` with everything in them. The three directories have to exist. The size is that of `/dev/shm`, and 0 means 64 MB |
| `set_setting(container, text, path length, value length)` | Changes a setting of the container in `/proc/sys`, for `docker run --sysctl`. The text is the path of its file, directly followed by the value |
| `protect(container)` | Makes parts of `/proc` and `/sys` read-only and hides others after mounting the container's files. The [engine rejects privileged mode](docker-api.md#creating-a-container) (`--privileged`). |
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

The disk worker has an instance of its own, with the kernel's memory in place of a program's.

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

To send the worker a message, the kernel thread adds 1 to `messages`, posts it, adds 1 to `bell`, and wakes whoever waits for `bell`. In another order, the worker could have the message before it is counted, and wait for one more. A worker that sleeps inside of the kernel would not see the message otherwise.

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

`host.prepare_files(to)` prepares this worker. It fills in two numbers: its thread, and the top of its stack. The worker has an instance like that of the disk worker, calls `host.attach(thread, 0, stack)`, and then only the exports that begin with `files.`. All of them return minus an error, and `files` is a number from `disk.open_container` or `disk.open_volume`. Paths follow symlinks on the way, but not one at the end, unless a slash or `/.` comes after it. Nothing leads out of the view.

| Export | |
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
- **Fork:** the child's worker copies `count` ranges from the memory with the number `parent` to its own, at the same addresses. The list is at `ranges` in the parent's memory, as pairs of start and length. Then it calls `fork_copied(1)`, and the parent goes on. The child's memory reaches as far as the last range, and the emulator adds an empty one behind the last page that the program may use. So the child of a small program is small, also if a large one was in the parent's memory before `exec`: a Go program needs 1.5 GB of addresses, and one starts Postgres in Docker's image. In Chromium on Linux the [page limit](#webassembly-memory-limits) counts the full size of each memory. A program in wasm gets the size of its parent. If the browser gives no room for the copy, it calls `fork_copied(0)`: `fork` returns `ENOMEM` in the parent, and nobody hears of the child.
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

- **Nobody has to wake up for it.** The emulator's table of mappings is at a fixed place in the memory of each process, and ends at the first empty entry. Page 0 says at address 16 where the emulator begins, and at address 24 where the bits are for pages that may have been written.
- **Looking costs memory.** A browser gives RAM to a page as soon as somebody reads it (512 MB for 512 MB, on a Mac), and programs reserve much more than they use. So it only looks where those bits are set, begins at the top of a stack, and makes larger and larger steps where it only finds zeros. Pages far behind such a gap can be missing from the number. After about 5 ms of zeros, it counts every page with its bit set, because the kernel thread can do nothing else meanwhile.
- **The lists ask all the time**, so they get numbers of at most 2 s ago, of 10 ms of counting at once, the oldest first. What has not run since the last count is not counted again.
- **What is not known:** the largest memory of children that have ended (`RUSAGE_CHILDREN`, `wait4`) is 0.

### Pause and resume calls

Container 0 means all of them.

| Export | |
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

`machine/src/moments.ts` uses these calls to [save and restore machine state](#saving-and-restoring-machine-state). They require a paused machine at rest.

| Export | |
|---|---|
| `save_memories() -> count` | Has one worker of each emulated process call `save_memory`. Returns how many there are. Call this before copying the kernel's memory |
| `wait_for_memories()` | Waits until they are done |
| `memory_parts(to, limit) -> count` | Lists the parts of the kernel's memory that are in use, as pairs of an address and a size. Returns how many there are, which can be more than `limit`. What is elsewhere does not matter |
| `leave_all()` | All threads leave wasm, and their workers get `HELD` |
| `last_pass() -> pass` | The highest pass that any worker has had |
| `restart(last pass)` | The first call after the kernel's memory was replaced. `next_start` returns every thread with kind 4, the pause is over, and the monotonic clock goes on where it was. The last pass is the one from before, so that no old worker can ever enter the kernel again. In a new machine, it is 0 |

### Gossamer host interface

Only for the kernel thread. `KernelGossamer` in `machine/src/kernel-gossamer.ts` uses these functions, and everybody else uses that. All of them begin with `gossamer_`.

What JavaScript has is an *end*: one side of a connection, or a Unix socket that waits for connections. The kernel gives it a number, which is free again after `gossamer_close`. When something changes, `NETWORK` rings, and `gossamer_next` says what it was, until it returns 0:

| `next()` | Details | |
|---|---|---|
| 1 | number | Something about this end has changed. Use `peek` and `room`. Ignore numbers that you do not know |
| 2 | number, container, from, to | A program wants a connection to the outside. Answer with `answer`. If 1 comes before that, the program has given up |
| 3 | number, listener, container, program | A program has connected to the socket `listener`. The program is only known for a Unix socket |
| 4 | container, from, to, data, length | A UDP packet to the outside |
| 5 | container, from, to, data, length | A ping. `from` is where it went. The packet is the answer, ready for `deliver` |
| 6 | container | Other ports are open than before |

`details()` returns the address of the structure that has the details. Some functions also take addresses from there. A packet stays where it is until the next call of a function in this section.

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

A *moment* is a runtime snapshot used by `Machine.save()` and `Machine.restore()`. The [browser engine API](docker-api.md#saved-states-and-recovery) does not expose these snapshots. [Suspend and Resume](saving.md#suspend-and-resume) use durable checkpoints. A [downloaded backup](saving.md#backup-and-restore) keeps files separately from running programs.

At rest, the machine's state consists of kernel memory, each container's shared memory, the used ranges of each process's memory, the disk stores and the kernel thread's state for all of them. Each component follows the [snapshot consistency rules](saving.md#rules-for-every-part).

[`Machine.save()`](../machine/src/moments.ts) takes a snapshot in four steps.

1. `pause(0)`. Threads come in at their next check-in, and waiting calls are interrupted. Each thread stops with all of its state in memory.
2. If there is a disk, `beginMoment()` of `StoredFiles`. From now on, neither the disk worker nor the files worker uses the kernel's memory. This comes second, because programs that wait for the disk only come to rest while it works.
3. As soon as `is_paused(0)` again, the kernel thread does everything else in one go, so that nobody can wake a thread meanwhile: it asks every part for what it knows, calls `save_memories`, copies the kernel's memory and the shared ones, and calls `wait_for_memories`.
4. `goOn()` for the files, and `go_on(0)`. The workers send their copies by message.

`Machine.restore(moment)` restores the snapshot.

1. `pause(0)`, until all threads rest, and `setBack(moment)` for the files. If the threads do not come to rest in 10 seconds, or the disk had no room to keep the files of that moment, it fails, and the machine goes on as it was. After this step, there is no way back: if something fails, the machine is broken.
2. `leave_all()`. When all workers are free, each saved process gets one of them, which copies the memory.
3. The kernel thread replaces the kernel's memory and the shared ones, calls `restart`, and gives every part what it knew. With a disk it holds guest workers until `goOnAndReopen()` reopens the stores and sets the [disk budget](#disk-usage-and-limits).

- **Parts:** whoever keeps something about containers or programs on the kernel thread is a `Part` (`containers.ts`) with `save()` and `restore(saved)`. What `save` returns must not change later.
- **The gate:** while the machine is saved or goes back, nobody may create, start or remove anything. So all methods of the kernel thread go through a `Gate`, except those that only wait for programs. Whoever reads the kernel's memory at another time, in several steps, has to use it too, as `Translations` does.
- **Numbers:** a process's memory keeps its number as long as the process lives, also after `execve`, and threads keep their slots. Both are also what they were before when the machine goes back. The pool finds memories and flags by them.
- **Output** has a place: `Output.at` says how many bytes the program had written before. If that is less than before, the machine went back. Whoever keeps output has to go back as well, because the program does not write it again.
- **`checkMoments`** in `MachineOptions` is for tests. Each worker compares its memory with the copy, after saving and after going back. The kernel's memory gets nonsense everywhere outside of `memory_parts`.

Only the same build of the kernel and the emulator can go on with a copy, because the kernel's memory has addresses of functions.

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

- These are the addresses in most large programs. In small ones the emulator is further down, see below.
- The memory begins with everything up to the end of that stack, and grows when a mapping needs it. The browser only uses RAM for pages that something was written to. Reserving addresses with `PROT_NONE` does not grow it.
- **A memory has no holes, and its size counts.** It reaches up to the last page that the program has opened. On Linux, Chromium gives a page 8, 16 or 32 GB for all memories together (`RLIMIT_DATA`), by the RAM of the PC, no matter how much of them is used, and on Windows they count as promised. On a Mac they cost nothing. When that is full, no memory can grow. So what programs open has to be far down (`cpu/crates/linux/src/reservations.rs`):
  - **A reservation of 256 MB or more leaves 256 MB in front of it**, as long as there is room. Programs open little of one, mostly at its beginning, and what they map later is in front of it.
  - **The emulator can ignore a high address hint.** `mmap` can return a lower address when a program such as V8 asks for a random one. A repeated request for the same address gets it.
  - **With `MAP_FIXED_NOREPLACE`, only reservations of 256 MB or more are refused**, and only until the program has asked 16 times for the same size, as with [far addresses](#far-addresses). Java tries three places between 2 and 4 GB for its heap, and then takes any. The heap is as large as before, and its short references stay in the fastest mode (`Compressed Oops mode: 32-bit`).
  - **What gets lost:** on Linux, a program gets each of these addresses at once if nothing is there. One that gives up after the first attempt does not work here.
  - **Open pages count even if a program never uses them.** For example, Node opens 256 MB for its code with one `mprotect` call. If an access traps in the middle of a translated region, the register values may be stale, so execution cannot simply resume at that instruction.

  | Program, idle | Reserved and not opened | Open | Highest open address |
  |---|---|---|---|
  | A server in Go (Caddy) | 1,148 MB | 127 MB | 1,024 MB |
  | Node 24 | 384 to 640 MB | 410 MB | 1,024 to 1,152 MB |
  | .NET 11, a web app | 2,095 MB | 207 MB | 1,400 MB |
  | Java 25, a web server | 1,335 MB | 220 MB | 1,941 MB |
  | The same with `-Xmx256m` | 552 MB | 220 MB | 1,186 MB |

  Each row shows one start. The runtime can allocate up to an eighth more memory to avoid frequent growth.
- **A new mapping begins as zeros.** Writing them would make the browser use RAM, so the emulator remembers which pages may hold something else (`cpu/crates/linux/src/used.rs`). Only these are cleared before they are used again, copied for `fork`, and saved. Translated code does not say where it writes. So everything that the program may write to counts, with one exception: Node makes 256 MB writable for its code, and gives them back with its next call. When `mprotect` opens 16 MB or more that nobody has used, only the interpreter runs until the next call, and it notices the first write (`Memory::protect`).
- **`malloc` of glibc** reserves 64 MB for each thread. When there is no room for a mapping, all of them give back what they have not opened. The rest of such a heap then only exists on paper (`cpu/crates/linux/src/reservations.rs`). Programs with 40 threads, such as Vite's bundler, need more addresses than there are otherwise.
- **Reservations that do not fit** get [far addresses](#far-addresses). These programs need that, and there is one way for all of them: WebAssembly in Node.js 22 and older, also for `fetch` (10 GB for each memory), later versions (4 GB), JavaScriptCore in Claude Code (32 GB), and programs made with GraalVM, such as the XML server in Red Hat's extension (32 GB).
- Layout is the same on every run. Nothing is random, so translated code can be reused. A library is at the same address in every program, unless something else is already there.
- **The emulator has four places**, and the same code is linked for each of them (`cpu/build.mjs`), so that all addresses in it stay constants. A process gets the first one that its program fits below:

  | File | It begins at | The memory of a process begins with |
  |---|---|---|
  | `emulator-96m.wasm` | `0x0600_0000` | 128 MB |
  | `emulator.wasm` | `0x0E00_0000` | 256 MB |
  | `emulator-1g.wasm` | `0x3E00_0000` | 1 GB |
  | `emulator-3g.wasm` | `0xBE00_0000` | 3 GB, all that there is |

  - **Small programs** that end below `0x0300_0000` use `emulator-96m.wasm`. Examples include shells, nginx, Redis and Postgres. A smaller memory leaves more room for other processes under Chromium's [memory limits](#webassembly-memory-limits) on Linux.
  - The last two are for programs that cannot be moved and reach far up, such as Claude Code, Codex and GitHub's Copilot.
  - **The heap ends at the first library.** So `brk` can add at least about 60 MB in a small program, and 130 MB in others. Linux has no such limit. glibc, musl, perl, awk and bash go on with `mmap` then. A program that only knows `sbrk` would run out of memory.
  - Everything around it moves along: the libraries in front of it, the stack and `mmap` behind it. The libraries have 32 MB in a small program, and 128 MB in others. A library is at another address there, so its translations exist twice if a container has both kinds. `mmap` first uses what a large program has left below, except for 128 MB behind its end, where the heap grows.
  - The kernel reads in the headers of a program where it ends (`programEnd` in `Start`), and `emulatorFor` in JavaScript takes the emulator. That a memory is larger at the beginning costs no RAM. But on Windows it counts as promised.
  - Page 0 of the memory says at address 16 where the emulator begins. Other threads, the child of a `fork` and a machine that was saved find the right one there. JavaScript tells the kernel's instance where the bytes about the pages are (`host.set_page_table`). Translated code imports this address as `env.pages`, so it does not depend on the emulator.
- **Bad addresses** become SIGSEGV or SIGBUS with the exact address (`si_addr`). Go, Java and .NET turn null pointers into errors that the program can handle, and others count on the page without access below a stack. On arm64, the top byte of an address is ignored, as on Linux.
  - **One byte for each 4 KB** of the process's own memory says what the program may do there: 1 to read, 2 to write, 4 to execute, as in `mmap`, and 0 if nothing is mapped. They begin 9 MB behind the beginning of the emulator (`guest::pages()`), which is usually `0x0E90_0000`. The emulator's memory map writes them, and its table has the rest.
  - The kernel looks at it when it copies something for a call of the program, and answers with EFAULT. Reading and writing files stops right before the forbidden page, as on Linux.
  - The interpreter looks at this byte for every access, which costs nothing that can be measured. Everything that is not simply allowed takes a slower way (`guest::memory::may_read`, `may_write`), also the shared window.
  - If only one end of the access is in a forbidden page, it is noticed if that is the upper one.
  - **Translated code does not look at the byte each time.** That costs a program 13 % and more. It always looks where the page is all that an access is about (`is_watched` in `cpu/crates/arm64/src/translate/loads.rs`): when a function stores its return address, when a zero is written a page or more below the stack pointer, so that a full stack shows, and for loads without a result, with which Java stops its threads.
  - **A process that counts on rights gets the look at every access**, for good (`memory_mode::RIGHTS`). It shows that when it has a handler for SIGSEGV and then takes the right to read or write away from pages in which it has put something (`Memory::counts_on`). Garbage collectors find changed pages like that. From then on, when `mprotect` returns, no other thread goes on with the old rights. Pages with nothing but zeros do not count (guard pages of new stacks), nor code, nor files that can only be read, nor the data of libraries, which the loader makes read-only. So Node, Claude Code, Python, .NET, Java, Go and PHP do not pay for it, and Ruby only when it moves its objects together (`GC.compact`), which needs it. `tests/guest/page_rights.c` tests it.
  - **What is not noticed then:** in all other processes, a forbidden access goes through once the code is translated. So it does if a program takes the rights away first and gets its handler later, or wants to hear of changes to its own code. After `munmap`, another thread can go on for a moment.
  - It also leaves the region before an instruction whose base register is a null pointer. Then the interpreter runs the instruction, and the registers in the signal frame are exact. Java and .NET look up the address of the instruction, so a trap in the middle of a region is not enough for them.

### Far addresses

A process only has a memory of 4 GB, and 3 GB of it are for itself. But Linux has addresses up to 2^47, and many programs count on that: they reserve 10 GB, 32 GB or more and use little of it, or they need an address of their own choice. Java wants 1 GB at a multiple of 4 GB for its classes, and MongoDB's `malloc` (tcmalloc) wants 1 GB for each of its uses, with a mark for the use in the upper bits. JavaScriptCore needs its heap at a certain distance from a multiple of 32 GB. So a process can have addresses above 4 GB, wherever it wants. See [far address translation](../cpu/crates/linux/src/far.rs).

- **There is one rule, and nobody looks at who asks.** As long as everything fits below 4 GB, an address is a place in the memory, and nothing is slower. A process gets far addresses for good when it reserves something that does not fit, or insists on an address above 4 GB.
- **Each 64 MB of addresses have a distance.** The lower half of an address plus its distance is the place in the process's own memory. The distances are in a table with 2^21 entries, 8 MB of addresses in the process itself. Only the few pages of it that somebody has written to need RAM. Address 32 of the process says where the table is, for the kernel and `strace`. Translated code imports it as `env.far`, a constant, so a worker takes out all regions when the table of its next program is somewhere else.
- **An entry is 0 where the program has nothing.** Then it leads to the last 64 MB below 4 GB, which no memory has, so translated code traps there. That is why a new table is right without anybody writing to it: `place = (address | 0xFC00_0000) + entry`, in 32 bits. The addresses below 4 GB have entries too, so nothing has to be compared.
- **A reservation needs no memory.** Only when the program opens a part of it, this part gets a place, with room around it: at most 256 MB at first. This is a window. It grows until something else is in the way. What the program opens far away in the same reservation gets a window of its own. A process can have 256 reservations and 512 windows.
- **Windows give back what nobody has written to** when something else finds no room (`shrink_windows`): first all but 16 MB next to what is used, then all but 1 MB, then everything. So 200 WebAssembly memories and an allocation of 1.2 GB beside eight of them fit. A window that has to grow takes from its neighbour what nobody has written to there. A process that has far addresses also gets them at once for reservations over 512 MB, so that these take nothing from the 3 GB.
- **The 64 MB next to a window have its distance too.** In `ldr x0, [x1, #-16]`, translated code looks for the distance of `x1`, which can be right behind the window.
- **Who wants an address of its own for 256 MB or more has to insist:** the first 16 requests for the same size fail. Java wants a far place for its heap too, but takes any other one after 13 attempts, and that is faster. For its classes it tries at least 30, and tcmalloc 1,000.
- **Other wishes only count for addresses that the program had before**, as JavaScriptCore's heap: it reserves 32 GB, gives most of them back and wants a part of them again. V8 wishes for random addresses, and says only later that a reservation is for code, which cannot run there.
- **Reservations that can be read** are zeros everywhere, as JavaScriptCore has them. A page gets its place when the interpreter reads it for the first time.
- **Heaps of glibc go there when few places are left.** A heap has to begin at a multiple of 64 MB, and even a small one takes such a place from everybody. neo4j has 50 threads, and then Java found no 64 MB in one piece for its classes, although 1 GB was free. So once a process has far addresses, and fewer than 16 places of 64 MB are free, the next heaps are far. The address is a multiple of 64 MB, but the place can be in any gap, with 4 MB at first.
- **Shared memory that is mapped twice** has a second name above 4 GB (see below). In a process with a table, these names have entries with the distance 0.
- **Only a process that has asked for this gets slower.** Its translated code loads the distance before each access with a pointer of 64 bits. `guest::memory_mode` is a part of the key of a translation.

**What is different from Linux:**

- A process can only use 3 to 4 GB at the same time. If a window cannot grow any more, `mprotect` fails with `ENOMEM`, which cannot happen on Linux. A window does not move, so this can happen although there is room elsewhere: to about 1 in 20 openings in a test that does everything at random (`far_at_random`). It is worse when several threads open a part, give it back and close it, each in a window of its own next to the others: 34 to 52 % were refused with six threads. A place that was ever written to stays with its window, also when nothing is in it any more. A part that is opened at once, or one that is mapped to be written with everything in it (AddressSanitizer's 16 TB), has to fit into the memory.
- Code cannot run at far addresses, so executable pages there are refused with `ENOMEM`. SBCL insists on that and does not start.
- `mremap` does not work there.
- A wrong address in the same 64 MB as a window, or in the next ones, can reach something else in the process, once the code is translated. All others trap. The interpreter and the kernel notice all of them.

### Memory behind the shared window

.NET reserves about 2 GB in each process, and 8 MB for the stack of each thread, so `dotnet watch` needs more than 3 GB. The details are in `cpu/crates/linux/src/beyond.rs`.

- **When `mmap` finds no room for new private pages, it maps them behind the shared window**, with far addresses. The program only sees that some of its addresses are higher than others. `ulimit -v` still says 3 GB, because programs calculate with that number how much they reserve.
- **The shared window ends at `0xD000_0000` or later then** (`guest::FIRST_BEHIND`), and address 20 of the process says where. If the process has shared memory behind that already, the window ends 64 MB behind the last of it, or right behind it if there is no room for so much. The 64 MB are for files that the program goes on to map. So this gives a process between 0 and 704 MB more.
- **The memory is larger than 3 GB then**, and no other one is. That is how JavaScript knows such a process. The maximum of a memory is 65,535 pages, so there is always an address that traps.
- **All of this has one distance,** `0x1000_0000` (`guest::DISTANCE_BEHIND`), and no other one leads behind the window. So the kernel and `strace` notice wrong addresses.
- **The kernel hands out the first 256 MB of the shared memory first,** and gives a process only places that it can see. If somebody else has mapped a file where a process cannot see it, the process gets a copy if nobody can write to the file, and `ENOMEM` otherwise.
- **Private copies of files can go there too.** A file that is mapped only to be read is such a copy if this process cannot see its place in the shared memory, and .NET maps all of its libraries like that. The copy keeps the rules of shared memory, so `mprotect` does not make it writable.
- **Heaps of glibc** can only begin at multiples of 64 MB, so there are at most 60 places in all, and .NET's own reservations cover half of them. When the places below the window are taken, a heap begins behind it with 4 MB, and grows if there is room.
- **A thread that finds no place for another heap uses the main one.** glibc asks for a heap first, then maps pages for this one block, and only if that fails too, it goes to the heap of `brk`. So `mmap` refuses those pages as long as `brk` has room (`Memory::map_for_thread`). Otherwise each small block has a mapping of its own. `dotnet watch` had hundreds of thousands. A thread that never had a heap cannot do that, and gets the pages.
- **What is refused:** about 2.4 GB or more of private memory in one piece, because no gap is that large. Java then ends with `Error occurred during initialization of VM` and `Could not reserve enough space for 3145728KB object heap`. `-Xmx2G` works. With `-Xmx2400m`, Java 21 for Alpine starts and Temurin 25 does not. Without `-Xmx`, Java takes 1 GB.
- When nothing is left there either, the program gets `ENOMEM`, as on Linux. The emulator keeps 24 MB for itself, so that it can still say so.

### Shared memory layout per container

Each container has one shared memory of at most 15,360 pages (960 MB). The last 64 MB below 4 GB must stay empty because invalid [far addresses](#far-addresses) lead there. Programs see it from `0xC000_0000` on: the address `a` there is the address `a - 0xC000_0000` in the shared memory.

- **Page 0: check-in flags.** Thread slot `n` has a 32-bit flag at address `n * 64`. The kernel sets it when a thread should come into the kernel: a signal, a stop, a pause. Programs only read it.
- **The rest: shared mappings.** The kernel hands out this part.
- The kernel thread belongs to no container. If it sets a flag, it calls `host.set_flag`, and JavaScript writes it into the memory of that container.

Each container needs its own shared memory because a program can change everything in its own process, including its emulator. See [Memory isolation limits](#memory-isolation-limits).
