//! Users, groups and capabilities. The rules are in `users.rs`.

use super::Args;
use crate::abi::{EFAULT, EINVAL, EPERM};
use crate::process::{self, Process};
use crate::program::Address;
use crate::settings;
use crate::thread::Thread;
use crate::users::{self, MAX_GROUPS, User};
use crate::{Error, Result};

/// The most groups that `setgroups` takes on Linux.
const MOST_GROUPS: u32 = 65536;

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    let process = thread.process();
    let [a, b, c] = [args.uint(0), args.uint(1), args.uint(2)];
    match number {
        90 => capget(process, args.address(0)?, args.address(1)?),
        91 => capset(thread, args.address(0)?, args.address(1)?),
        143 => change(thread, |user| user.set_real_and_effective_gid(a, b)),
        144 => change(thread, |user| user.set_gid(a)),
        145 => change(thread, |user| user.set_real_and_effective_uid(a, b)),
        146 => change(thread, |user| user.set_uid(a)),
        147 => change(thread, |user| user.set_all_uids(a, b, c).map(drop)),
        148 => {
            let user = process.user.get();
            write_ids(args, [user.uid, user.euid, user.suid])
        }
        149 => change(thread, |user| user.set_all_gids(a, b, c).map(drop)),
        150 => {
            let user = process.user.get();
            write_ids(args, [user.gid, user.egid, user.sgid])
        }
        151 => {
            let before = process.user.lock().fsuid;
            change(thread, |user| Ok(user.set_file_uid(a)))?;
            Ok(before as i64)
        }
        152 => {
            let before = process.user.lock().fsgid;
            change(thread, |user| Ok(user.set_file_gid(a)))?;
            Ok(before as i64)
        }
        158 => getgroups(process, args.int(0), args.address(1)?),
        159 => setgroups(thread, a, args.address(1)?),
        174 => Ok(process.user.lock().uid as i64),
        175 => Ok(process.user.lock().euid as i64),
        176 => Ok(process.user.lock().gid as i64),
        177 => Ok(process.user.lock().egid as i64),
        _ => Err(Error(super::ENOSYS)),
    }
}

/// Changes the user of the process, all or nothing.
pub fn change(thread: &Thread, apply: impl FnOnce(&mut User) -> Result<()>) -> Result<i64> {
    let process = thread.process();
    let mut user = process.user.lock();
    let before = *user;
    let mut after = before;
    apply(&mut after)?;
    *user = after;
    drop(user);
    if settings::is_change_of_rights(&before, &after) {
        process.settings.lock().is_dumpable = false;
        thread.settings.lock().signal_of_parent = 0;
    }
    Ok(0)
}

fn write_ids(args: &Args, ids: [u32; 3]) -> Result<i64> {
    for (index, id) in ids.iter().enumerate() {
        args.address(index)?.write(id)?;
    }
    Ok(0)
}

fn getgroups(process: &Process, room: i32, to: Address) -> Result<i64> {
    let user = process.user.get();
    let groups = user.groups();
    if room < 0 || room > 0 && room < groups.len() as i32 {
        return Err(Error(EINVAL));
    }
    if room > 0 {
        for (index, group) in groups.iter().enumerate() {
            to.add(index as u32 * 4).write(group)?;
        }
    }
    Ok(groups.len() as i64)
}

fn setgroups(thread: &Thread, count: u32, from: Address) -> Result<i64> {
    if !thread.process().can(users::SETGID) {
        return Err(Error(EPERM));
    }
    if count > MOST_GROUPS {
        return Err(Error(EINVAL));
    }
    let mut groups = [0u32; MAX_GROUPS + 1];
    let known = (count as usize).min(groups.len());
    for (index, group) in groups[..known].iter_mut().enumerate() {
        *group = from.add(index as u32 * 4).read()?;
    }
    change(thread, |user| user.set_groups(&groups[..known]))
}

// --- Capabilities ---------------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct Header {
    version: u32,
    pid: i32,
}

/// The lower or the upper 32 capabilities.
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Half {
    effective: u32,
    permitted: u32,
    inheritable: u32,
}

const VERSION_3: u32 = 0x2008_0522;

/// How many halves this version of the structure has. For an unknown version, tells
/// the program the newest one.
fn halves(header: Address) -> Result<u32> {
    match header.read::<u32>()? {
        0x1998_0330 => Ok(1),
        0x2007_1026 | VERSION_3 => Ok(2),
        _ => {
            header.write(&VERSION_3)?;
            Err(Error(EINVAL))
        }
    }
}

fn capget(process: &'static Process, header: Address, to: Address) -> Result<i64> {
    let count = match halves(header) {
        // This is how programs ask for the version.
        Err(Error(EINVAL)) if to == Address::NULL => return Ok(0),
        result => result?,
    };
    if to == Address::NULL {
        return Ok(0);
    }
    let Header { pid, .. } = header.read()?;
    if pid < 0 {
        return Err(Error(EINVAL));
    }
    let user = process::with_process(process, pid, |process| process.user.get())?;
    for index in 0..count {
        let half = |set: u64| (set >> (index * 32)) as u32;
        let half = Half {
            effective: half(user.effective),
            permitted: half(user.permitted),
            inheritable: half(user.inheritable),
        };
        to.add(index * size_of::<Half>() as u32).write(&half)?;
    }
    Ok(0)
}

fn capset(thread: &Thread, header: Address, from: Address) -> Result<i64> {
    let count = halves(header)?;
    let Header { pid, .. } = header.read()?;
    // Only the caller can change its own.
    if pid != 0 && pid != thread.tid.get() {
        return Err(Error(EPERM));
    }
    if from == Address::NULL {
        return Err(Error(EFAULT));
    }
    let mut sets = [0u64; 3];
    for index in 0..count {
        let half: Half = from.add(index * size_of::<Half>() as u32).read()?;
        for (set, half) in sets.iter_mut().zip([half.effective, half.permitted, half.inheritable]) {
            *set |= (half as u64) << (index * 32) & users::ALL;
        }
    }
    let [effective, permitted, inheritable] = sets;
    change(thread, |user| user.set_capabilities(effective, permitted, inheritable))
}
