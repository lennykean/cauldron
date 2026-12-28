//! What there is at the moment, for the host: containers, processes, threads and runs.
//!
//! Every entry is a few numbers of 32 bits. docs/machine.md says what they mean, under
//! "Pausing".

use crate::abi::EINVAL;
use crate::container::{self, CONTAINERS};
use crate::process;
use crate::thread::{self, Life, Thread};
use crate::{Error, Result, runs};

struct List {
    to: *mut i32,
    limit: usize,
    /// How many there are, also those that there is no room for.
    count: usize,
}

impl List {
    fn add<const LENGTH: usize>(&mut self, entry: [i32; LENGTH]) {
        if self.count < self.limit {
            unsafe { self.to.cast::<[i32; LENGTH]>().add(self.count).write(entry) };
        }
        self.count += 1;
    }
}

/// Writes up to `limit` entries. Returns how many there are.
pub fn list(what: u32, to: *mut i32, limit: usize) -> Result<usize> {
    let mut list = List { to, limit, count: 0 };
    match what {
        0 => list_containers(&mut list),
        1 => list_processes(&mut list),
        2 => list_threads(&mut list),
        3 => runs::each(|number, container, pid, status| {
            list.add([number as i32, container as i32, pid, status]);
        }),
        _ => return Err(Error(EINVAL)),
    }
    Ok(list.count)
}

fn list_containers(list: &mut List) {
    let _table = process::lock();
    for container in &CONTAINERS {
        let state = match container.state.get() {
            container::State::Free => continue,
            container::State::Created => 1,
            container::State::Running | container::State::Ending => 2,
            container::State::Ended => 3,
        };
        let processes = process::all_in(container).count() as i32;
        list.add([container.number() as i32, state, processes, container.status.get()]);
    }
}

fn list_processes(list: &mut List) {
    let _table = process::lock();
    for process in process::all() {
        let state = match process.state.get() {
            process::State::Free | process::State::Creating => continue,
            process::State::Running => 1,
            process::State::Ending => 2,
            process::State::Ended => 3,
        };
        let parent = match process.parent.get() {
            0 => 0,
            number => process::at(number).pid.get(),
        };
        list.add([
            process.number() as i32,
            process.container.get() as i32,
            process.pid.get(),
            parent,
            process.memory() as i32,
            process.machine() as i32,
            state,
            process.threads.get() as i32,
        ]);
    }
}

fn list_threads(list: &mut List) {
    let state_of = |thread: &Thread| match thread.life() {
        Life::Held | Life::Saved => 3,
        Life::Running | Life::Parked if thread.is_asleep() => 2,
        _ => 1,
    };
    let _table = process::lock();
    for thread in thread::all().filter(|thread| thread.process.get() != 0) {
        list.add([
            thread.index() as i32,
            thread.process.get() as i32,
            thread.tid.get(),
            thread.cpu.get() as i32,
            state_of(thread),
            0,
            0,
            0,
        ]);
    }
}
