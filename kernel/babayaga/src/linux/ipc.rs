//! System V shared memory, semaphores and message queues.

use super::{Args, ENOSYS};
use crate::abi::{E2BIG, EINVAL, Timespec};
use crate::container::Container;
use crate::program::Address;
use crate::shared_memory::segments;
use crate::system_v::semaphores::{self, Operation};
use crate::system_v::{IPC_INFO, IPC_RMID, IPC_SET, IPC_STAT, MAY_WRITE, Rights, messages};
use crate::thread::Thread;
use crate::users::User;
use crate::{Error, Result};
use alloc::vec::Vec;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let container = container(thread);
    let user = &user(thread);
    let memory = thread.process().memory();
    match number {
        186 => container.messages.get(user, args.int(0), args.int(1)).map(i64::from),
        187 => msgctl(thread, args.int(0), args.int(1), args.address(2)),
        188 => msgrcv(thread, args),
        189 => msgsnd(thread, args),
        190 => container.semaphores.get(user, args.int(0), args.int(1), args.int(2)).map(i64::from),
        191 => semctl(thread, args),
        192 => semtimedop(thread, args, args.address(3)?),
        193 => semtimedop(thread, args, Address::NULL),
        194 => {
            container.shared.get_segment(thread, args.int(0), args.long(1) as u64, args.int(2)).map(i64::from)
        }
        195 => shmctl(thread, args.int(0), args.int(1), args.address(2)),
        196 => container
            .shared
            .attach(thread, memory, args.int(0), args.long(1) as u64, args.int(2))
            .map(|address| address.0 as i64),
        197 => done(container.shared.detach(thread, memory, args.long(0) as u64)),
        _ => Err(Error(ENOSYS)),
    }
}

fn container(thread: &Thread) -> &'static Container {
    thread.process().container()
}

fn user(thread: &Thread) -> User {
    thread.process().user.get()
}

fn done(result: Result<()>) -> Result<i64> {
    result.map(|()| 0)
}

// --- Shared memory -------------------------------------------------------------------------

/// `struct shminfo64`: what `ipcs -l` shows.
#[repr(C)]
#[derive(Clone, Copy)]
struct SegmentLimits {
    longest: u64,
    shortest: u64,
    most: u64,
    most_in_process: u64,
    most_pages: u64,
    unused: [u64; 4],
}

/// `struct shm_info`: what `ipcs -u` shows.
#[repr(C)]
#[derive(Clone, Copy)]
struct SegmentTotals {
    count: i32,
    unused: u32,
    pages: u64,
    pages_in_memory: u64,
    swapped: [u64; 3],
}

fn shmctl(thread: &'static Thread, id: i32, command: i32, address: Result<Address>) -> Result<i64> {
    const LOCK: i32 = 11;
    const UNLOCK: i32 = 12;
    const STAT: i32 = 13;
    const INFO: i32 = 14;
    const STAT_ANY: i32 = 15;
    if command < 0 || id < 0 {
        return Err(Error(EINVAL));
    }
    let shared = &container(thread).shared;
    let user = user(thread);
    match command {
        IPC_INFO => {
            let most = segments::MOST_SEGMENTS as u64;
            address?.write(&SegmentLimits {
                longest: segments::LONGEST,
                shortest: 1,
                most,
                most_in_process: most,
                most_pages: segments::LONGEST,
                unused: [0; 4],
            })?;
            Ok(shared.segment_totals().0)
        }
        INFO => {
            let (last, count, pages) = shared.segment_totals();
            address?.write(&SegmentTotals {
                count: count as i32,
                unused: 0,
                pages,
                pages_in_memory: pages,
                swapped: [0; 3],
            })?;
            Ok(last)
        }
        IPC_STAT | STAT | STAT_ANY => {
            let is_index = command != IPC_STAT;
            let (id, description) = shared.describe_segment(&user, id, is_index, command != STAT_ANY)?;
            address?.write(&description)?;
            Ok(if is_index { id as i64 } else { 0 })
        }
        IPC_SET => {
            let new: segments::Description = address?.read()?;
            done(shared.change_segment(&user, id, &new.rights))
        }
        IPC_RMID => done(shared.remove_segment(&user, id)),
        LOCK | UNLOCK => done(shared.lock_segment(thread, id, command == LOCK)),
        _ => Err(Error(EINVAL)),
    }
}

// --- Semaphores -----------------------------------------------------------------------------

/// `struct semid64_ds` on arm64.
#[repr(C)]
#[derive(Clone, Copy)]
struct SetArm {
    rights: Rights,
    used: i64,
    changed: i64,
    count: u64,
    unused: [u64; 2],
}

/// The same on x86-64.
#[repr(C)]
#[derive(Clone, Copy)]
struct SetX86 {
    rights: Rights,
    used: i64,
    unused_1: u64,
    changed: i64,
    unused_2: u64,
    count: u64,
    unused: [u64; 2],
}

fn semtimedop(thread: &'static Thread, args: &Args, timeout: Address) -> Result<i64> {
    let timeout = timeout.read_optional::<Timespec>()?;
    let count = args.uint(2) as usize;
    if count > semaphores::MOST_OPERATIONS {
        return Err(Error(E2BIG));
    }
    if count == 0 {
        return Err(Error(EINVAL));
    }
    let list = args.address(1)?;
    let mut operations = Vec::with_capacity(count);
    for index in 0..count {
        operations.push(list.add((index * size_of::<Operation>()) as u32).read()?);
    }
    let id = args.int(0);
    if id < 0 {
        return Err(Error(EINVAL));
    }
    let timeout = timeout.map(|timeout| timeout.nanoseconds()).transpose()?;
    let until = || thread.deadline_after(timeout);
    done(container(thread).semaphores.operate(thread, &user(thread), id, operations, until))
}

fn semctl(thread: &'static Thread, args: &Args) -> Result<i64> {
    const GET_PID: i32 = 11;
    const GET_VALUE: i32 = 12;
    const GET_ALL: i32 = 13;
    const GET_WAITING: i32 = 14;
    const GET_WAITING_FOR_ZERO: i32 = 15;
    const SET_VALUE: i32 = 16;
    const SET_ALL: i32 = 17;
    const STAT: i32 = 18;
    const INFO: i32 = 19;
    const STAT_ANY: i32 = 20;
    let [id, number, command] = [args.int(0), args.int(1), args.int(2)];
    let address = args.address(3);
    if id < 0 {
        return Err(Error(EINVAL));
    }
    let semaphores = &container(thread).semaphores;
    let user = user(thread);
    let pid = thread.pid.get();
    match command {
        IPC_INFO | INFO => {
            let (last, sets, count) = semaphores.totals();
            let highest = semaphores::HIGHEST_VALUE;
            // How many sets and semaphores there are, or the size of a structure and a limit.
            let (one, two) = if command == INFO { (sets as i32, count as i32) } else { (20, highest) };
            // `struct seminfo`, with Linux's limits.
            const MOST: i32 = 1_024_000_000;
            address?.write(&[MOST, 32_000, MOST, MOST, 32_000, 500, 500, one, highest, two])?;
            Ok(last)
        }
        IPC_STAT | STAT | STAT_ANY => {
            let is_index = command != IPC_STAT;
            let set = semaphores.describe(&user, id, is_index, command != STAT_ANY)?;
            let semaphores::Description { id, rights, used, changed, count } = set;
            let unused = [0; 2];
            if thread.process().is_x86() {
                address?.write(&SetX86 { rights, used, unused_1: 0, changed, unused_2: 0, count, unused })?;
            } else {
                address?.write(&SetArm { rights, used, changed, count, unused })?;
            }
            Ok(if is_index { id as i64 } else { 0 })
        }
        GET_ALL => {
            let values = semaphores.values(&user, id)?;
            let to = address?;
            for (index, value) in values.iter().enumerate() {
                to.add(index as u32 * 2).write(value)?;
            }
            Ok(0)
        }
        SET_ALL => {
            let count = semaphores.check(&user, id, MAY_WRITE)?;
            let from = address?;
            let values: Result<Vec<u16>> =
                (0..count).map(|index| from.add(index as u32 * 2).read()).collect();
            done(semaphores.set_values(&user, pid, id, &values?))
        }
        GET_VALUE => semaphores.value(&user, id, number).map(|(value, _)| value as i64),
        GET_PID => semaphores.value(&user, id, number).map(|(_, pid)| pid as i64),
        GET_WAITING => semaphores.waiting(&user, id, number).map(|(higher, _)| higher as i64),
        GET_WAITING_FOR_ZERO => semaphores.waiting(&user, id, number).map(|(_, zero)| zero as i64),
        SET_VALUE => done(semaphores.set_value(&user, pid, id, number, args.int(3))),
        IPC_SET => {
            // The rights are at the start in both.
            let new: Rights = address?.read()?;
            done(semaphores.change_rights(&user, id, &new))
        }
        IPC_RMID => done(semaphores.remove(&user, id)),
        _ => Err(Error(EINVAL)),
    }
}

// --- Message queues ---------------------------------------------------------------------------

/// The type comes before the data.
const TYPE_SIZE: u32 = 8;

fn msgsnd(thread: &'static Thread, args: &Args) -> Result<i64> {
    let from = args.address(1)?;
    let kind: i64 = from.read()?;
    let (id, len) = (args.int(0), args.long(2) as u64);
    if len > messages::LONGEST as u64 || id < 0 || kind < 1 {
        return Err(Error(EINVAL));
    }
    let data = messages::read_data(from.add(TYPE_SIZE), len as usize)?;
    done(container(thread).messages.send(thread, &user(thread), id, kind, data, args.int(3)))
}

fn msgrcv(thread: &'static Thread, args: &Args) -> Result<i64> {
    let (id, room) = (args.int(0), args.long(2));
    if id < 0 || room < 0 {
        return Err(Error(EINVAL));
    }
    let room = room.min(messages::LONGEST as i64) as usize;
    if messages::is_copy(args.int(4))? {
        messages::read_data(args.address(1)?, room)?;
    }
    let messages = &container(thread).messages;
    let (kind, data) = messages.receive(thread, &user(thread), id, room, args.long(3), args.int(4))?;
    let data = &data[..data.len().min(room)];
    let to = args.address(1)?;
    to.write(&kind)?;
    to.add(TYPE_SIZE).write_bytes(data)?;
    Ok(data.len() as i64)
}

fn msgctl(thread: &'static Thread, id: i32, command: i32, address: Result<Address>) -> Result<i64> {
    const STAT: i32 = 11;
    const INFO: i32 = 12;
    const STAT_ANY: i32 = 13;
    if id < 0 || command < 0 {
        return Err(Error(EINVAL));
    }
    let queues = &container(thread).messages;
    let user = user(thread);
    match command {
        IPC_INFO | INFO => {
            let (last, count, messages, bytes) = queues.totals();
            let most = messages::MOST_BYTES as i32;
            let most_queues = messages::MOST_QUEUES as i32;
            // `struct msginfo`: what there is, or Linux's limits.
            let [one, two, three] = if command == INFO {
                [count as i32, messages as i32, bytes as i32]
            } else {
                [most_queues * (most / 1024), most, most]
            };
            address?.write(&[one, two, messages::LONGEST as i32, most, most_queues, 16, three, 0xffff])?;
            Ok(last)
        }
        IPC_STAT | STAT | STAT_ANY => {
            let is_index = command != IPC_STAT;
            let (id, description) = queues.describe(&user, id, is_index, command != STAT_ANY)?;
            address?.write(&description)?;
            Ok(if is_index { id as i64 } else { 0 })
        }
        IPC_SET => {
            let new: messages::Description = address?.read()?;
            done(queues.change(&user, id, &new))
        }
        IPC_RMID => done(queues.remove(&user, id)),
        _ => Err(Error(EINVAL)),
    }
}
