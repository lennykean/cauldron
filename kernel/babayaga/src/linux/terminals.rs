//! ioctl, for terminals and everything else that has some.

use super::Args;
use super::files::set_owner;
use crate::abi::*;
use crate::devices::Device;
use crate::file_system::Kind;
use crate::files::{O_ASYNC, OpenFile, SpecialKind};
use crate::program::Address;
use crate::thread::Thread;
use crate::{Error, Result, pts, terminal};

// These work on every open file.
const FIONREAD: u32 = 0x541B;
const FIONBIO: u32 = 0x5421;
const FIONCLEX: u32 = 0x5450;
const FIOCLEX: u32 = 0x5451;
const FIOASYNC: u32 = 0x5452;
const FIOSETOWN: u32 = 0x8901;
const SIOCSPGRP: u32 = 0x8902;
const FIOGETOWN: u32 = 0x8903;
const SIOCGPGRP: u32 = 0x8904;
const FIOQSIZE: u32 = 0x5460;
const FIGETBSZ: u32 = 2;
const FICLONE: u32 = 0x4004_9409;
const FICLONERANGE: u32 = 0x4020_940D;

/// Opens the slave of a master, without a path. The argument is the flags, and the
/// result is a number for it.
const TIOCGPTPEER: u32 = 0x5441;

const TIOCSCTTY: u32 = 0x540E;

/// How much `/dev/random` knows, in bits. Since Linux 5.17, that is always this much.
const RNDGETENTCNT: u32 = 0x8004_5200;
const ENTROPY: i32 = 256;

pub fn call(thread: &'static Thread, _number: u32, args: &Args) -> Result<i64> {
    let (fd, request) = (args.int(0), args.uint(1));
    let process = thread.process();
    let files = &process.files;
    let file = files.get(fd)?;
    let address = || args.address(2);
    match request {
        FIOCLEX | FIONCLEX => files.set_close_on_exec(fd, request == FIOCLEX)?,
        FIONBIO => {
            let is_on = address()?.read::<i32>()? != 0;
            file.set_flag(O_NONBLOCK, is_on);
        }
        FIOASYNC => {
            // nginx starts no workers if this fails for their sockets.
            let is_on = address()?.read::<i32>()? != 0;
            if is_on && !file.has_signals() {
                return Err(Error(ENOTTY));
            }
            file.set_flag(O_ASYNC, is_on);
        }
        // F_SETOWN and F_GETOWN under other names. Only sockets know them.
        FIOSETOWN | SIOCSPGRP if is_socket(&file) => {
            set_owner(thread, &file, address()?.read()?, false)?;
        }
        FIOGETOWN | SIOCGPGRP if is_socket(&file) => {
            let owner = file.signals.lock().owner;
            address()?.write(&owner)?;
        }
        // Only for a file that can also be read.
        TIOCSCTTY if file.is_write_only() && terminal::of(&file).is_ok() => return Err(Error(EPERM)),
        TIOCGPTPEER => {
            let (terminal, is_master) = terminal::of(&file)?;
            if !is_master {
                return Err(Error(EIO));
            }
            let flags = args.uint(2);
            let peer = open_peer(thread, &file, terminal.number, flags)?;
            return files.add(peer, flags & O_CLOEXEC != 0, 0).inspect_err(|_| peer.release()).map(i64::from);
        }
        _ => return for_file(&file, request, args.long(2)),
    }
    Ok(0)
}

fn is_socket(file: &OpenFile) -> bool {
    file.special().is_some_and(|special| special.kind() == SpecialKind::Socket)
}

/// What depends on the kind of the file.
fn for_file(file: &OpenFile, request: u32, argument: i64) -> Result<i64> {
    if let Some(special) = file.special() {
        return special.control(request, argument);
    }
    let write = |value: i32| Address::of(argument as u64)?.write(&value);
    match request {
        FIONREAD => write(file.waiting_bytes()?)?,
        FIOQSIZE => {
            let location = file.location().ok_or(Error(ENOTTY))?;
            let attributes = location.attributes(location.node)?;
            if !matches!(attributes.kind, Kind::File | Kind::Directory) {
                return Err(Error(ENOTTY));
            }
            Address::of(argument as u64)?.write(&(attributes.blocks * 512))?;
        }
        FIGETBSZ if file.location().is_some() => write(4096)?,
        FICLONE | FICLONERANGE if file.location().is_some() => return Err(Error(EOPNOTSUPP)),
        RNDGETENTCNT if is_random(file) => write(ENTROPY)?,
        _ => return Err(Error(ENOTTY)),
    }
    Ok(0)
}

fn is_random(file: &OpenFile) -> bool {
    let device = file.location().and_then(|location| location.attributes(location.node).ok()?.device.into());
    device.and_then(Device::with_number) == Some(Device::Random)
}

fn open_peer(
    thread: &'static Thread,
    master: &OpenFile,
    number: u32,
    flags: u32,
) -> Result<&'static OpenFile> {
    // The master came from `/dev/pts/ptmx`, so the slave is next to it.
    let ptmx = master.location().ok_or(Error(EIO))?;
    let location = ptmx.sibling(pts::node_of(number), Kind::CharDevice);
    crate::files::open_device(thread.process(), location, pts::Name::new(number).bytes(), flags)
}
