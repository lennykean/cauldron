//! Sets of semaphores.
//!
//! An operation changes several semaphores of a set at once, or waits until it can. Those
//! that wait are in a queue. Whoever changes a semaphore carries out the operations of
//! others that have become possible, in the order in which they came.

use super::{IPC_NOWAIT, MAY_READ, MAY_WRITE, Rights, Table};
use crate::abi::{E2BIG, EAGAIN, EFBIG, EIDRM, EINTR, EINVAL, ENOMEM, ENOSPC, ERANGE};
use crate::clock;
use crate::file_system::Time;
use crate::sync::{Guard, Lock};
use crate::thread::{THREADS, Thread, ThreadSet};
use crate::users::User;
use crate::{Error, Result};
use alloc::vec::Vec;

/// The most semaphores in a set.
pub const MOST_IN_SET: usize = 32_000;
/// The most operations in one call.
pub const MOST_OPERATIONS: usize = 500;
pub const MOST_SETS: usize = 32_000;
/// The most in all sets. Linux allows more, but this is memory of the kernel.
const MOST_SEMAPHORES: usize = 1 << 20;
pub const HIGHEST_VALUE: i32 = 32_767;

/// Going back when the process ends.
const SEM_UNDO: i16 = 0x1000;

/// `struct sembuf`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Operation {
    number: u16,
    change: i16,
    flags: i16,
}

#[derive(Clone, Copy)]
#[repr(C)]
struct Semaphore {
    value: i32,
    /// The process that has changed it last.
    pid: i32,
}

#[repr(C)]
struct Set {
    semaphores: Vec<Semaphore>,
    /// In seconds since 1970.
    used: i64,
    changed: i64,
    waiting: Vec<Request>,
}

/// An operation that has to wait.
#[repr(C)]
struct Request {
    /// The indexes of the thread and of its process.
    thread: usize,
    process: u32,
    pid: i32,
    operations: Vec<Operation>,
    /// Which part of it is not possible yet.
    blocked_by: Operation,
}

impl Request {
    /// Does it only wait until semaphores are zero?
    fn changes_nothing(&self) -> bool {
        self.operations.iter().all(|operation| operation.change == 0)
    }
}

/// What happens to a set when a process ends.
#[repr(C)]
struct Undo {
    process: u32,
    set: i32,
    /// What to add to each semaphore.
    changes: Vec<i16>,
}

#[repr(C)]
struct State {
    sets: Table<Set>,
    /// How many semaphores there are in all sets.
    count: usize,
    undos: Vec<Undo>,
    /// What became of operations whose threads do not know it yet, by thread.
    finished: Vec<(usize, Result<()>)>,
}

#[repr(C)]
pub struct Semaphores(Lock<State>);

/// What to know about a set, for `semctl`.
pub struct Description {
    pub id: i32,
    pub rights: Rights,
    pub used: i64,
    pub changed: i64,
    pub count: u64,
}

/// The caller of a call.
#[derive(Clone, Copy)]
pub struct Caller {
    /// Index + 1.
    pub process: u32,
    pub pid: i32,
}

fn seconds() -> i64 {
    clock::date().div_euclid(clock::SECOND)
}

impl State {
    const EMPTY: Self = Self { sets: Table::EMPTY, count: 0, undos: Vec::new(), finished: Vec::new() };

    /// Tries an operation. It is done as a whole or not at all. `Err` with the part that
    /// has to wait means that it is not possible yet.
    fn perform(
        &mut self,
        id: i32,
        caller: Caller,
        operations: &[Operation],
    ) -> Result<core::result::Result<(), Operation>> {
        let State { sets, undos, .. } = self;
        let set = &mut sets.get(id)?.value;
        let is_this = |undo: &Undo| undo.process == caller.process && undo.set == id;
        let mut undo = undos.iter_mut().find(|undo| is_this(undo));
        for (index, operation) in operations.iter().enumerate() {
            let number = operation.number as usize;
            let value = set.semaphores[number].value + operation.change as i32;
            let back = match &undo {
                Some(undo) if operation.flags & SEM_UNDO != 0 => {
                    undo.changes[number] as i32 - operation.change as i32
                }
                _ => 0,
            };
            let must_wait = value < 0 || operation.change == 0 && value != 0;
            let is_too_much = value > HIGHEST_VALUE || i16::try_from(back).is_err();
            if must_wait || is_too_much {
                for done in &operations[..index] {
                    let number = done.number as usize;
                    set.semaphores[number].value -= done.change as i32;
                    if let Some(undo) = undo.as_mut().filter(|_| done.flags & SEM_UNDO != 0) {
                        undo.changes[number] = undo.changes[number].wrapping_add(done.change);
                    }
                }
                return if must_wait { Ok(Err(*operation)) } else { Err(Error(ERANGE)) };
            }
            set.semaphores[number].value = value;
            if let Some(undo) = undo.as_mut().filter(|_| operation.flags & SEM_UNDO != 0) {
                undo.changes[number] = back as i16;
            }
        }
        for operation in operations {
            set.semaphores[operation.number as usize].pid = caller.pid;
        }
        Ok(Ok(()))
    }

    /// Makes a place to note what has to be undone, if an operation asks for that.
    fn prepare_undo(&mut self, id: i32, process: u32, operations: &[Operation]) -> Result<()> {
        let is_there = self.undos.iter().any(|undo| undo.process == process && undo.set == id);
        if is_there || operations.iter().all(|operation| operation.flags & SEM_UNDO == 0) {
            return Ok(());
        }
        let count = self.sets.get(id)?.value.semaphores.len();
        let mut changes = Vec::new();
        self.undos.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        changes.try_reserve_exact(count).map_err(|_| Error(ENOMEM))?;
        changes.resize(count, 0);
        self.undos.push(Undo { process, set: id, changes });
        Ok(())
    }

    /// Carries out what others wait for, as far as it is possible now. Returns whom to wake.
    fn update(&mut self, id: i32) -> ThreadSet {
        let mut woken = ThreadSet::EMPTY;
        while let Some((index, result)) = self.next_possible(id) {
            let Ok(object) = self.sets.get(id) else { break };
            let request = object.value.waiting.remove(index);
            if result.is_ok() {
                object.value.used = seconds();
            }
            self.finished.push((request.thread, result));
            woken.insert(&THREADS[request.thread]);
        }
        woken
    }

    /// Finds the next request that does not have to wait any more, and carries it out. As in
    /// Linux, those that only wait for a zero come first.
    fn next_possible(&mut self, id: i32) -> Option<(usize, Result<()>)> {
        let count = self.sets.get(id).ok()?.value.waiting.len();
        for changes_nothing in [true, false] {
            for index in 0..count {
                let request = &mut self.sets.get(id).ok()?.value.waiting[index];
                if request.changes_nothing() != changes_nothing {
                    continue;
                }
                let caller = Caller { process: request.process, pid: request.pid };
                let operations = core::mem::take(&mut request.operations);
                let outcome = self.perform(id, caller, &operations);
                let request = &mut self.sets.get(id).ok()?.value.waiting[index];
                request.operations = operations;
                match outcome {
                    Ok(Ok(())) => return Some((index, Ok(()))),
                    Ok(Err(operation)) => request.blocked_by = operation,
                    Err(error) => return Some((index, Err(error))),
                }
            }
        }
        None
    }

    fn take_finished(&mut self, thread: &Thread) -> Option<Result<()>> {
        let index = self.finished.iter().position(|(index, _)| *index == thread.index())?;
        Some(self.finished.swap_remove(index).1)
    }

    fn forget_request(&mut self, id: i32, thread: &Thread) {
        if let Ok(object) = self.sets.get(id) {
            object.value.waiting.retain(|request| request.thread != thread.index());
        }
    }
}

impl Semaphores {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NEW: Self = Self(Lock::new(State::EMPTY));

    /// Forgets everything.
    pub fn clear(&self) {
        let old = core::mem::replace(&mut *self.0.lock(), State::EMPTY);
        drop(old);
    }

    /// `semget`.
    pub fn get(&self, user: &User, key: i32, count: i32, flags: i32) -> Result<i32> {
        let wanted = usize::try_from(count).ok().filter(|&count| count <= MOST_IN_SET);
        let wanted = wanted.ok_or(Error(EINVAL))?;
        let mut state = self.0.lock();
        let before = state.count;
        let fits = |set: &Set| if wanted <= set.semaphores.len() { Ok(()) } else { Err(Error(EINVAL)) };
        let mut created = 0;
        let id = state.sets.find_or_create(user, key, flags, MOST_SETS, fits, |_| {
            if wanted == 0 {
                return Err(Error(EINVAL));
            }
            if before + wanted > MOST_SEMAPHORES {
                return Err(Error(ENOSPC));
            }
            let mut semaphores = Vec::new();
            semaphores.try_reserve_exact(wanted).map_err(|_| Error(ENOMEM))?;
            semaphores.resize(wanted, Semaphore { value: 0, pid: 0 });
            created = wanted;
            Ok(Set { semaphores, used: 0, changed: seconds(), waiting: Vec::new() })
        })?;
        state.count += created;
        Ok(id)
    }

    /// `semop` and `semtimedop`. `until` is on the monotonic clock.
    pub fn operate(
        &self,
        thread: &'static Thread,
        user: &User,
        id: i32,
        operations: Vec<Operation>,
        until: impl FnOnce() -> Option<Time>,
    ) -> Result<()> {
        if operations.len() > MOST_OPERATIONS {
            return Err(Error(E2BIG));
        }
        let caller = Caller { process: thread.process.get(), pid: thread.pid.get() };
        let mut state = self.0.lock();
        let object = state.sets.get(id)?;
        let count = object.value.semaphores.len();
        if operations.iter().any(|operation| operation.number as usize >= count) {
            return Err(Error(EFBIG));
        }
        let changes = operations.iter().any(|operation| operation.change != 0);
        object.rights.check(user, if changes { MAY_WRITE } else { MAY_READ })?;
        state.prepare_undo(id, caller.process, &operations)?;
        let blocked_by = match state.perform(id, caller, &operations)? {
            Ok(()) => {
                state.sets.get(id)?.value.used = seconds();
                let woken = if changes { state.update(id) } else { ThreadSet::EMPTY };
                drop(state);
                woken.wake();
                return Ok(());
            }
            Err(operation) if operation.flags as i32 & IPC_NOWAIT != 0 => return Err(Error(EAGAIN)),
            Err(operation) => operation,
        };
        // There is always room for the results of those that wait.
        let room = state.sets.iter().map(|object| object.value.waiting.len()).sum::<usize>() + 1;
        state.finished.try_reserve(room).map_err(|_| Error(ENOMEM))?;
        let waiting = &mut state.sets.get(id)?.value.waiting;
        waiting.try_reserve(1).map_err(|_| Error(ENOMEM))?;
        let Caller { process, pid } = caller;
        waiting.push(Request { thread: thread.index(), process, pid, operations, blocked_by });
        self.wait(state, thread, id, until())
    }

    /// Sleeps until somebody has carried out the operation of the current thread.
    fn wait<'a>(
        &'a self,
        mut state: Guard<'a, State>,
        thread: &'static Thread,
        id: i32,
        until: Option<Time>,
    ) -> Result<()> {
        loop {
            let seen = thread.wakeups();
            drop(state);
            thread.sleep(seen, until);
            state = self.0.lock();
            if let Some(result) = state.take_finished(thread) {
                return result;
            }
            let is_over = until.is_some_and(|until| clock::now() >= until);
            if thread.has_signal() || is_over {
                state.forget_request(id, thread);
                return Err(Error(if is_over { EAGAIN } else { EINTR }));
            }
        }
    }

    /// Undoes what a process has done, because it ends. This can run on the kernel thread.
    pub fn release(&self, caller: Caller) {
        let mut state = self.0.lock();
        let mut woken = ThreadSet::EMPTY;
        while let Some(index) = state.undos.iter().position(|undo| undo.process == caller.process) {
            let undo = state.undos.swap_remove(index);
            let Ok(object) = state.sets.get(undo.set) else { continue };
            for (semaphore, &change) in object.value.semaphores.iter_mut().zip(&undo.changes) {
                if change != 0 {
                    semaphore.value = (semaphore.value + change as i32).clamp(0, HIGHEST_VALUE);
                    semaphore.pid = caller.pid;
                }
            }
            object.value.used = seconds();
            woken.insert_all(state.update(undo.set));
        }
        drop(state);
        woken.wake();
    }

    // --- semctl ---------------------------------------------------------------------------

    /// Runs `find` with the set that has this ID, or with `by_index` this index.
    pub fn describe(&self, user: &User, id: i32, by_index: bool, checks: bool) -> Result<Description> {
        let mut state = self.0.lock();
        let object = if by_index { state.sets.at(id)? } else { state.sets.get(id)? };
        if checks {
            object.rights.check(user, MAY_READ)?;
        }
        Ok(Description {
            id: object.id,
            rights: object.rights,
            used: object.value.used,
            changed: object.value.changed,
            count: object.value.semaphores.len() as u64,
        })
    }

    /// The highest index of a set, how many sets there are, and how many semaphores.
    pub fn totals(&self) -> (i64, usize, usize) {
        let state = self.0.lock();
        (state.sets.last_index(), state.sets.len(), state.count)
    }

    pub fn values(&self, user: &User, id: i32) -> Result<Vec<u16>> {
        let mut state = self.0.lock();
        let object = state.sets.get(id)?;
        object.rights.check(user, MAY_READ)?;
        let semaphores = &object.value.semaphores;
        let mut values = Vec::new();
        values.try_reserve_exact(semaphores.len()).map_err(|_| Error(ENOMEM))?;
        values.extend(semaphores.iter().map(|semaphore| semaphore.value as u16));
        Ok(values)
    }

    /// Checks that the user may read, and returns how many semaphores the set has.
    pub fn check(&self, user: &User, id: i32, wanted: i32) -> Result<usize> {
        let mut state = self.0.lock();
        let object = state.sets.get(id)?;
        object.rights.check(user, wanted)?;
        Ok(object.value.semaphores.len())
    }

    /// The value of one semaphore, and the process that has changed it last.
    pub fn value(&self, user: &User, id: i32, number: i32) -> Result<(i32, i32)> {
        let mut state = self.0.lock();
        let semaphore = *find(&mut state, user, id, number, MAY_READ)?;
        Ok((semaphore.value, semaphore.pid))
    }

    /// How many threads wait until a semaphore is higher, and how many until it is zero.
    pub fn waiting(&self, user: &User, id: i32, number: i32) -> Result<(i32, i32)> {
        let mut state = self.0.lock();
        find(&mut state, user, id, number, MAY_READ)?;
        let mut counts = (0, 0);
        for request in &state.sets.get(id)?.value.waiting {
            if request.blocked_by.number as i32 == number {
                *(if request.blocked_by.change < 0 { &mut counts.0 } else { &mut counts.1 }) += 1;
            }
        }
        Ok(counts)
    }

    pub fn set_value(&self, user: &User, pid: i32, id: i32, number: i32, value: i32) -> Result<()> {
        if !(0..=HIGHEST_VALUE).contains(&value) {
            return Err(Error(ERANGE));
        }
        let mut state = self.0.lock();
        // Here Linux looks at the number before the rights.
        let count = state.sets.get(id)?.value.semaphores.len();
        if usize::try_from(number).map_or(true, |number| number >= count) {
            return Err(Error(EINVAL));
        }
        *find(&mut state, user, id, number, MAY_WRITE)? = Semaphore { value, pid };
        self.after_setting(state, id, |undo| undo.changes[number as usize] = 0)
    }

    /// The caller has checked that there are as many values as semaphores.
    pub fn set_values(&self, user: &User, pid: i32, id: i32, values: &[u16]) -> Result<()> {
        let mut state = self.0.lock();
        let object = state.sets.get(id)?;
        object.rights.check(user, MAY_WRITE)?;
        if object.value.semaphores.len() != values.len() {
            return Err(Error(EIDRM)); // Somebody has removed it in the meantime.
        }
        if values.iter().any(|&value| value as i32 > HIGHEST_VALUE) {
            return Err(Error(ERANGE));
        }
        for (semaphore, &value) in object.value.semaphores.iter_mut().zip(values) {
            *semaphore = Semaphore { value: value as i32, pid };
        }
        self.after_setting(state, id, |undo| undo.changes.fill(0))
    }

    /// Setting a value forgets what processes wanted to undo.
    fn after_setting(&self, mut state: Guard<State>, id: i32, forget: impl Fn(&mut Undo)) -> Result<()> {
        state.undos.iter_mut().filter(|undo| undo.set == id).for_each(forget);
        state.sets.get(id)?.value.changed = seconds();
        let woken = state.update(id);
        drop(state);
        woken.wake();
        Ok(())
    }

    pub fn change_rights(&self, user: &User, id: i32, new: &Rights) -> Result<()> {
        let mut state = self.0.lock();
        let object = state.sets.owned(id, user)?;
        object.rights.change(new)?;
        object.value.changed = seconds();
        Ok(())
    }

    pub fn remove(&self, user: &User, id: i32) -> Result<()> {
        let mut state = self.0.lock();
        state.sets.owned(id, user)?;
        let Some(set) = state.sets.remove(id) else { return Err(Error(EINVAL)) };
        state.count -= set.semaphores.len();
        state.undos.retain(|undo| undo.set != id);
        let mut woken = ThreadSet::EMPTY;
        for request in &set.waiting {
            state.finished.push((request.thread, Err(Error(EIDRM))));
            woken.insert(&THREADS[request.thread]);
        }
        drop(state);
        woken.wake();
        Ok(())
    }

    /// For /proc/sysvipc/sem.
    pub fn each(&self, mut each: impl FnMut(Description)) {
        let state = self.0.lock();
        for object in state.sets.iter() {
            each(Description {
                id: object.id,
                rights: object.rights,
                used: object.value.used,
                changed: object.value.changed,
                count: object.value.semaphores.len() as u64,
            });
        }
    }
}

fn find<'a>(
    state: &'a mut State,
    user: &User,
    id: i32,
    number: i32,
    wanted: i32,
) -> Result<&'a mut Semaphore> {
    let object = state.sets.get(id)?;
    object.rights.check(user, wanted)?;
    let number = usize::try_from(number).map_err(|_| Error(EINVAL))?;
    object.value.semaphores.get_mut(number).ok_or(Error(EINVAL))
}
