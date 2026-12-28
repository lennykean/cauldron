//! `inotify_init1`, `inotify_add_watch` and `inotify_rm_watch`. See inotify.rs.

use super::{Args, check_flags, open_for};
use crate::abi::*;
use crate::file_system::Kind;
use crate::files::SpecialKind;
use crate::inotify::{Inotify, KEEP_LINK, ONLY_DIRECTORIES};
use crate::linux::files::Text;
use crate::paths::{self, LastLink};
use crate::thread::Thread;
use crate::{Error, Result};

pub fn call(thread: &'static Thread, number: u32, args: &Args) -> Result<i64> {
    match number {
        26 => create(thread, args.uint(0)),
        27 => add_watch(thread, args),
        _ => {
            with_file(thread, args.int(0), |file| file.stop_watching(args.int(1)))?;
            Ok(0)
        }
    }
}

fn create(thread: &'static Thread, flags: u32) -> Result<i64> {
    check_flags(flags)?;
    open_for(O_RDONLY, thread, Inotify::new(thread.process())?, flags)
}

/// Does something with a file of this kind. It stays open during that time.
fn with_file<T>(thread: &Thread, fd: i32, act: impl FnOnce(&'static Inotify) -> Result<T>) -> Result<T> {
    let file = thread.process().files.get(fd)?;
    act(file.special_of(SpecialKind::Watches).ok_or(Error(EINVAL))?)
}

fn add_watch(thread: &'static Thread, args: &Args) -> Result<i64> {
    let mask = args.uint(2);
    Inotify::check_mask(mask)?;
    thread.process().files.get(args.int(0))?;
    Inotify::check_ways(mask)?;
    with_file(thread, args.int(0), |file| {
        let process = thread.process();
        let mut text = Text::new();
        let path = text.read(args.address(1))?;
        let last_link = if mask & KEEP_LINK != 0 { LastLink::Keep } else { LastLink::Follow };
        let start = process.start_of(AT_FDCWD, path)?;
        let found = paths::walk(process, &start, path, last_link)?.file.ok_or(Error(ENOENT))?;
        if mask & ONLY_DIRECTORIES != 0 && found.kind != Kind::Directory {
            return Err(Error(ENOTDIR));
        }
        process.may(&found, R_OK)?;
        file.watch(&found, mask).map(i64::from)
    })
}
