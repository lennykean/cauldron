//! Runs random programs on the CPU of an arm64 Linux, and compares what they leave behind with
//! the interpreter.
//!
//! ```text
//! programs FIRST COUNT [JOBS]     writes numbers with 32 bits: one that changes with the generator,
//!                                 the first two arguments, and one for each program. That is for
//!                                 what it has left behind, or 0 if it takes too long, or accesses
//!                                 memory that is not there
//! programs trace NUMBER           to find where the interpreter is different as wasm: how many
//!                                 instructions a program runs, a number for the registers after
//!                                 each of them, and its code and its data at the end
//! ```
//!
//! The programs come from `cpu/crates/trial/src/program/ending.rs`. `cpu/test/translate/programs.mjs`
//! starts this in the project's virtual machine, and runs the same programs as translated code.

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
mod cpu;
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
#[path = "../../../trial/src/program/mod.rs"]
#[allow(dead_code)] // The other kind of programs is not for a real CPU.
mod program;
#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
#[path = "../../tests/hardware/random.rs"]
mod random;

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
extern crate alloc;

fn main() {
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    compare::main();
    #[cfg(not(all(target_os = "linux", target_arch = "aarch64")))]
    println!("This needs Linux on an arm64 CPU: node cpu/test/translate/programs.mjs --record");
}

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
mod compare {
    use crate::cpu::{Outcome, prepare, run};
    use crate::program::{DATA_SIZE, EndingProgram, digest, digest_registers, fingerprint};
    use arm64::{Arm64, Cpu, access};
    use guest::{Architecture, Exit, memory};
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::Relaxed};

    /// Programs with more instructions than this are left out.
    const LIMIT: u32 = 200_000;

    /// What a program has left behind.
    struct End {
        cpu: Cpu,
        exit: Exit,
        digest: u32,
        memory: Vec<u64>,
        /// How many instructions have run, if somebody has counted.
        steps: u32,
    }

    /// What all programs together have done.
    #[derive(Default)]
    struct Totals {
        steps: AtomicU64,
        /// How many programs have ended at their end, with another breakpoint or an instruction
        /// that does not exist, and by jumping to where no code is.
        at_end: AtomicU64,
        early: AtomicU64,
        away: AtomicU64,
        most_steps: AtomicU64,
    }

    impl Totals {
        fn add(&self, end: &End) {
            self.steps.fetch_add(end.steps as u64, Relaxed);
            self.most_steps.fetch_max(end.steps as u64, Relaxed);
            let is_end = end.exit == Exit::Break
                && memory::read::<u32>(&end.cpu.control, end.cpu.control.pc) == 0xD420_0000;
            let kind = match end.exit {
                Exit::Lookup => &self.away,
                _ if is_end => &self.at_end,
                _ => &self.early,
            };
            kind.fetch_add(1, Relaxed);
        }
    }

    pub fn main() {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let number = |text: &String| text.parse::<u64>().expect("a number");
        if args[0] == "trace" {
            return trace(number(&args[1]));
        }
        let numbers: Vec<u64> = args.iter().map(number).collect();
        let [first, count, ref rest @ ..] = numbers[..] else {
            panic!("programs FIRST COUNT [JOBS]")
        };
        let jobs = rest.first().copied().unwrap_or(1);
        let results: &[AtomicU32] = shared_after_fork(count as usize);
        let totals: &Totals = &shared_after_fork(1)[0];
        // The programs need fixed addresses, so there is a process for each job.
        let children: Vec<i32> = (0..jobs)
            .map(|job| match unsafe { libc::fork() } {
                0 => {
                    prepare();
                    let mistakes = work(first, job, jobs, results, totals);
                    unsafe { libc::_exit((mistakes > 0) as i32) }
                }
                child => child,
            })
            .collect();
        let mut is_fine = true;
        for child in children {
            let mut status = 0;
            unsafe { libc::waitpid(child, &mut status, 0) };
            is_fine &= status == 0;
        }
        prepare();
        let header = [fingerprint(), first as u32, count as u32];
        let numbers = header.into_iter().chain(results.iter().map(|result| result.load(Relaxed)));
        let bytes: Vec<u8> = numbers.flat_map(u32::to_le_bytes).collect();
        std::io::stdout().write_all(&bytes).unwrap();
        let skipped = results.iter().filter(|result| result.load(Relaxed) == 0).count();
        let Totals { steps, at_end, early, away, most_steps } = totals;
        eprintln!(
            "{count} programs from {first} on, {skipped} of them left out. {steps:?} instructions, up to \
             {most_steps:?} in one. {at_end:?} came to their end, {early:?} stopped earlier, and {away:?} jumped away."
        );
        std::process::exit(if is_fine { 0 } else { 1 });
    }

    fn trace(number: u64) {
        prepare();
        let mut digests = Vec::new();
        let end = in_steps(&EndingProgram::new(number), |cpu| digests.push(digest_registers(cpu)));
        let memory = end.expect("the program ends").memory;
        let mut bytes = (digests.len() as u32).to_le_bytes().to_vec();
        bytes.extend(digests.into_iter().flat_map(u32::to_le_bytes));
        bytes.extend(memory.into_iter().flat_map(u64::to_le_bytes));
        std::io::stdout().write_all(&bytes).unwrap();
    }

    /// Memory full of zeros, which stays the same one after `fork`.
    fn shared_after_fork<T>(count: usize) -> &'static [T] {
        let (access, flags) =
            (libc::PROT_READ | libc::PROT_WRITE, libc::MAP_SHARED | libc::MAP_ANON);
        let size = count * size_of::<T>();
        let address = unsafe { libc::mmap(std::ptr::null_mut(), size, access, flags, -1, 0) };
        assert!(address != libc::MAP_FAILED);
        unsafe { std::slice::from_raw_parts(address.cast(), count) }
    }

    /// Runs every program whose turn it is. Returns the number of mistakes.
    fn work(first: u64, job: u64, jobs: u64, results: &[AtomicU32], totals: &Totals) -> usize {
        let mut mistakes = 0;
        for index in (job..results.len() as u64).step_by(jobs as usize) {
            match compare(first + index, totals) {
                Ok(result) => results[index as usize].store(result, Relaxed),
                Err(mistake) => {
                    mistakes += 1;
                    if mistakes <= 5 {
                        eprintln!("Program {}: {mistake}", first + index);
                    }
                }
            }
        }
        mistakes
    }

    /// Runs a program with the interpreter and with the CPU.
    fn compare(number: u64, totals: &Totals) -> Result<u32, String> {
        let program = EndingProgram::new(number);
        let Some(steps) = in_steps(&program, |_| {}) else { return Ok(0) };
        let fast = in_fast_loop(&program);
        if fast.digest != steps.digest {
            return Err(format!(
                "the fast loop does not do what steps do\n{}",
                differences(&program, &steps, &fast)
            ));
        }
        let mut text = String::new();
        // An exclusive store can fail for no reason, for example because of a signal.
        for _ in 0..5 {
            let cpu = program.load();
            let end = match run(cpu, program.code()) {
                Outcome::End(cpu, exit) => End::new(&program, cpu, exit),
                Outcome::Fault(cpu, address) => {
                    return Err(format!(
                        "the CPU cannot access {address:x} at {:x}",
                        cpu.control.pc
                    ));
                }
                Outcome::Endless(cpu) => {
                    return Err(format!("the CPU never ends, and is at {:x}", cpu.control.pc));
                }
            };
            if end.digest == steps.digest {
                totals.add(&steps);
                return Ok(end.digest);
            }
            text = differences(&program, &end, &steps);
        }
        Err(format!("the CPU has the first of these values, the interpreter the second\n{text}"))
    }

    impl End {
        fn new(program: &EndingProgram, cpu: Cpu, exit: Exit) -> End {
            let ranges = program.data().map(|start| start..start + DATA_SIZE);
            let addresses = std::iter::once(program.code()).chain(ranges).flatten();
            let memory = addresses.step_by(8).map(|at| memory::read(&cpu.control, at)).collect();
            End { digest: digest(program, &cpu, exit), cpu, exit, memory, steps: 0 }
        }
    }

    /// Runs a program with the interpreter, one instruction at a time. `None` if it takes too
    /// long, or accesses something else than its code and its data. `after` gets the registers
    /// after each instruction.
    fn in_steps(program: &EndingProgram, mut after: impl FnMut(&Cpu)) -> Option<End> {
        let (mut cpu, code) = (program.load(), program.code());
        let is_there = |address: u64, length: u64| {
            code.start <= address && address + length <= code.end
                || program
                    .data()
                    .any(|data| data <= address && address + length <= data + DATA_SIZE)
        };
        for steps in 0..LIMIT {
            let pc = cpu.control.pc;
            if !code.contains(&pc) || !pc.is_multiple_of(4) {
                return Some(End { steps, ..End::new(program, cpu, Exit::Lookup) });
            }
            let instruction = memory::read(&cpu.control, pc);
            if access(&cpu, instruction).is_some_and(|(address, length)| !is_there(address, length))
            {
                return None;
            }
            let exit = Arm64::step(&mut cpu);
            after(&cpu);
            if !matches!(exit, Exit::Lookup | Exit::CodeChanged) {
                return Some(End { steps, ..End::new(program, cpu, exit) });
            }
        }
        None
    }

    /// The same with the interpreter's fast loop. It is known that the program ends.
    fn in_fast_loop(program: &EndingProgram) -> End {
        let (mut cpu, code) = (program.load(), program.code());
        while code.contains(&cpu.control.pc) && cpu.control.pc.is_multiple_of(4) {
            match Arm64::interpret(&mut cpu) {
                Exit::Lookup | Exit::CodeChanged => {}
                exit => return End::new(program, cpu, exit),
            }
        }
        End::new(program, cpu, Exit::Lookup)
    }

    /// Lists what is different.
    fn differences(program: &EndingProgram, one: &End, two: &End) -> String {
        let mut text = String::new();
        let mut check = |name: String, a: u128, b: u128| {
            if a != b && text.len() < 2000 {
                text += &format!("    {name}: {a:x} and {b:x}\n");
            }
        };
        check("exit".into(), one.exit as u128, two.exit as u128);
        check("pc".into(), one.cpu.control.pc as u128, two.cpu.control.pc as u128);
        for i in 0..32 {
            check(format!("x{i}"), one.cpu.x[i] as u128, two.cpu.x[i] as u128);
            check(format!("v{i}"), one.cpu.v[i], two.cpu.v[i]);
        }
        check("nzcv".into(), one.cpu.nzcv as u128, two.cpu.nzcv as u128);
        check("fpcr".into(), one.cpu.fpcr as u128, two.cpu.fpcr as u128);
        check("fpsr".into(), one.cpu.fpsr as u128, two.cpu.fpsr as u128);
        check("tpidr".into(), one.cpu.tpidr as u128, two.cpu.tpidr as u128);
        let ranges = program.data().map(|start| start..start + DATA_SIZE);
        let addresses = std::iter::once(program.code()).chain(ranges).flatten().step_by(8);
        for (at, (a, b)) in addresses.zip(one.memory.iter().zip(&two.memory)) {
            check(format!("memory at {at:x}"), *a as u128, *b as u128);
        }
        text
    }
}
