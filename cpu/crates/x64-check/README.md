# x86-64 interpreter validation

When an image contains [x86-64 Linux programs](../../../docs/how-it-works/programs.md), Cauldron's [CPU emulator](../../README.md) uses the [interpreter](../x64) to execute their instructions. These tests check decoding, results and register state. They can run on a development computer without an x86-64 processor. See [x86-64 instruction support](../../../docs/machine.md#x86-64-instruction-support) for what programs can use.

## Run the checks

Follow the [development setup](../../../docs/development/README.md). From the repository root, load the tools and run the Rust tests.

```sh
. tools/env.sh
cd cpu
cargo test -p x64 -p x64-check
ALL=1 cargo test --release -p x64-check
```

The [Rust records test](tests/records.rs) and [WebAssembly runner](wasm.mjs) sample the first 1/16 of the recorded states for each instruction, rounded down. This leaves the `breaks` class with zero of its ten states. Use `ALL=1` for full coverage of the records.

From `cpu/`, run all states of the `shift` class or the three FEX tests whose names contain `adc_atomic`. A successful comparison reports `0 wrong`. Check the FEX test count too. A filter that matches nothing also reports `0 wrong`.

```sh
cargo run --release -p x64-check -- check shift
cargo run --release -p x64-check -- fex adc_atomic
```

For the Wasm build, return to the repository root. The script builds the `wasm32-unknown-unknown` target and runs it in Node.js. Use `SIMD=0` to disable Wasm SIMD.

```sh
cd ..
node cpu/crates/x64-check/wasm.mjs shift
ALL=1 node cpu/crates/x64-check/wasm.mjs
```

### Interpret differences

Each [record](src/record.rs) stores a seed for the initial states and two hashes per instruction, one for the sample and one for all states. To see individual mismatches, supply the class and instruction number printed by the Rust test. For example, this command compares instruction 12 in `shift` and prints details for up to five differing runs.

```sh
sh cpu/crates/x64-check/record.sh explain shift 12
```

[`record.sh`](record.sh) needs Rust's `x86_64-unknown-linux-musl` target, the project's Docker VM and Alpine from the mirror at `127.0.0.1:5001`. In the project’s arm64 VM, QEMU runs the x86-64 binary. `explain` leaves the records intact.

**Recording overwrites the selected files.** After changing a [case](src/case.rs), a [class](src/class.rs) or `normalize` in `record.rs`, regenerate the affected classes with a command such as `sh cpu/crates/x64-check/record.sh shift`. Omitting the class rewrites every record.

## Test inputs

| Reference | Coverage |
|---|---|
| [FEX-Emu tests](fex/tests.txt) | 1,254 programs with expected results checked against real CPUs. The [Wasm runner](src/wasm.rs) skips 16 that need addresses above the 32-bit limit. |
| [QEMU 10.0 records](records) | 54 classes of up to 1,000 instructions. Each instruction has 1,000 or 2,000 random states except in `breaks`. |
| [iced-x86](../x64/tests/decode.rs) | Instruction validity, length and operands for 3 million random byte strings by default |
| [x87 reference values](functions.txt) | 1,050 inputs for seven functions including `fsin` |

[`fex.ts`](fex.ts) collects the [FEX-Emu tests under the MIT license](fex/LICENSE). [`functions.ts`](functions.ts) calculates the x87 reference values with `bc`. The [accuracy tests](tests/functions.rs) require an error below one unit in the last place for these x87 functions. They check relative error separately for `rcpps` and `rsqrtps`.

## QEMU differences from the Intel manual

The [case generator](src/case.rs) avoids some inputs where QEMU and Intel’s Software Developer’s Manual differ. The [record comparison](src/record.rs) masks other differences and excludes flags that `Case::undefined_flags` marks as undefined.

| Instruction | QEMU 10.0 | Intel or interpreter behavior |
|---|---|---|
| Any, with REX and then another prefix | Uses the REX prefix | Ignores it (volume 2, 2.2.1) |
| `cmpxchg8b`, `cmpxchg16b` with 66, F2 or F3 | Undefined | Nothing forbids them. F2 and F3 are hints |
| `call`, `ret` with 66 | 2 bytes on the stack, like AMD's CPUs | Always 8 bytes ("f64" in the table of opcodes) |
| `ret n`, `enter n` with n ≥ 32,768 | A negative number | A number of bytes |
| `invd`, `wbinvd` | Does nothing | Not allowed in a program |
| `bsf`, `bsr` of 0, with 4 bytes | Clears the upper half of the register | Undefined. Real CPUs do not touch the register, and programs rely on that |
| Floating point with denormal numbers | Never sets DE, in MXCSR and in the x87 unit | Sets it |
| Arithmetic with two NaNs, SSE | The one with the larger significand | The first operand (volume 1, table 4-7) |
| Results that are only too small before rounding, with FTZ | 0, and an underflow | The result. It counts after rounding (volume 1, 4.9.1.5) |
| `minps` and its relatives, with DAZ | Returns the denormal number | It counts as 0, so the result is 0 |
| `pcmpestri`, `pcmpestrm` with REX.W | The lengths have 32 bits | 64 bits |
| x87 `fld`, `fild` and arithmetic with a number in memory | Rounds the number to the current precision first | Precision only matters for the result of additions, multiplications, divisions and roots (volume 1, 8.1.5.2) |
| `frndint`, `fprem`, `fprem1` | Uses the selected precision | These instructions ignore the precision setting |
| x87 `fscale` of two NaNs | The second one if it is signaling | The quiet one, or the larger one |
| x87 `fmul` and others with a signaling NaN in memory | Treats it as a quiet one | A quiet one in the register wins |
| x87 C1 | Never changes it | How the result was rounded |
| x87 stack overflow or underflow | Does not notice | IE, SF and C1, and the "indefinite" NaN |
| x87 `fprem1` | C0, C1 and C3 are always 0 | They are the last 3 bits of the quotient |
| x87 `fldcw`, `fldenv`, `frstor` | Leave ES and B as they were | Set them if the new control word reports an error that is waiting (volume 1, 8.1.3.3) |
| x87 `fldenv`, `fnsave`, `frstor` with REX.W | The environment has 56 bytes | 28 bytes. Only 66 changes that |
| x87 `fnstenv`, `fnsave` | 0 in the unused halves of the first three fields | Reserved. The interpreter writes ones |
| x87 `fxtract`, `fsqrt`, `fincstp`, `fdecstp` | Change C0, C2 and C3 | Undefined |
| Writes to MMX registers | Leave the exponent alone | Set all of its bits (volume 3, 14.2) |
| `emms` | Leaves TOP alone | Sets it to 0 (the same table) |
| `cvtpi2pd` with a number in memory | Marks all x87 registers as used | Does not touch them. `cvtpi2ps` does |
| `fxsave` | Leaves out the last opcode and the bytes behind each register | The interpreter writes zeros there |

## Intentional emulation differences

- `cpuid` reports support through SSE4.2, `popcnt` and `cmpxchg16b`. AVX, BMI and AES instructions are undefined. `tzcnt` and `lzcnt` execute as `bsf` and `bsr`.
- The interpreter accepts unaligned addresses even for SSE instructions that require 16-byte alignment.
- A failed `cmpxchg` comparison with a register leaves its upper half unchanged. This follows observed CPU behavior even though the manual describes a write.
- When a program changes upcoming instructions within a block, the interpreter can still run the old instructions until a jump. The manual calls for a jump after such a change.
- An MMX instruction ignores a pending x87 error.
- The interpreter treats far jumps and calls, `iretq`, `int 0x80` and instructions that expose system state such as `sldt` and `smsw` as undefined.
