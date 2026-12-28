//! What runs the program's code.

use alloc::boxed::Box;
use arm64::Arm64;
use guest::{Exit, changes, memory};
use linux::architecture::Linux;
use linux::run::Engine;
use linux::threads::Common;
use translate::{Dispatcher, Translate};
use x64::X64;

/// What runs the programs of each architecture.
pub trait Engines: Linux {
    type Engine: Engine<Self>
    where
        Self: Sized;
    fn engine(thread: &mut Common) -> Self::Engine
    where
        Self: Sized;
}

impl Engines for Arm64 {
    type Engine = Translated<Arm64>;
    fn engine(thread: &mut Common) -> Translated<Arm64> {
        Translated::of(thread)
    }
}

impl Engines for X64 {
    type Engine = Interpreted;
    fn engine(_: &mut Common) -> Interpreted {
        Interpreted
    }
}

/// Only the interpreter, for a CPU that the translator has no rules for.
pub struct Interpreted;

impl<A: Linux> Engine<A> for Interpreted {
    fn run(&mut self, cpu: &mut A::Cpu) -> Exit {
        // Not longer, so that browsers use the optimized version of this function soon.
        for _ in 0..10_000 {
            match A::interpret(cpu) {
                Exit::Lookup if memory::flag(A::control(cpu)) => return Exit::Interrupt,
                Exit::Lookup => {}
                exit => return exit,
            }
        }
        Exit::Lookup
    }

    fn interpret(&mut self, cpu: &mut A::Cpu) -> Exit {
        A::interpret(cpu)
    }

    fn mode_changed(&mut self) {}

    fn mappings_changed(&mut self) {}
}

/// Translated code, and the interpreter for everything that does not run often.
pub struct Translated<A: Translate>(&'static mut Dispatcher<A>);

impl<A: Translate> Translated<A> {
    /// The dispatcher that belongs to a thread. It is there until the process ends, because a
    /// thread can go on in here again at any time, for example after a trap.
    pub fn of(thread: &mut Common) -> Translated<A> {
        if thread.engine == 0 {
            thread.engine = Box::into_raw(Box::new(Dispatcher::<A>::new())) as usize as u32;
        }
        Translated(unsafe { &mut *(thread.engine as usize as *mut Dispatcher<A>) })
    }
}

impl<A: Linux + Translate> Engine<A> for Translated<A> {
    fn run(&mut self, cpu: &mut A::Cpu) -> Exit {
        self.0.run(cpu)
    }

    fn interpret(&mut self, cpu: &mut A::Cpu) -> Exit {
        let exit = Dispatcher::<A>::interpret(cpu);
        if exit != Exit::CodeChanged {
            return exit;
        }
        changes::changed(A::control(cpu).exit_info & !63, 64);
        Exit::Lookup
    }

    fn mode_changed(&mut self) {
        changes::changed(0, 1 << 32);
    }

    fn mappings_changed(&mut self) {}
}
