//! Extended attributes. File systems store any name. The rules about who may use
//! which ones are here.

use super::*;
use crate::file_system::{CAPABILITY, Kind, Rule};
use crate::heap::Buffer;
use crate::host;
use crate::mounts::Location;
use crate::names::{self, Path};
use crate::process::Process;
use crate::users;

/// There is no attribute with this name.
const ENODATA: i32 = Error::NO_DATA.0;

const NAME_LIMIT: usize = 255;
const VALUE_LIMIT: u32 = 65536;
const LIST_LIMIT: u32 = 65536;

const ONLY_NEW: u32 = 1;
const ONLY_REPLACE: u32 = 2;

const ACCESS_LIST: &[u8] = b"system.posix_acl_access";
const DEFAULT_ACCESS_LIST: &[u8] = b"system.posix_acl_default";

/// The calls come in threes: with a path, with a path whose last symlink is not
/// followed, and with an open file.
fn find(thread: &'static Thread, variant: u32, args: &Args) -> Result<Location> {
    let process = thread.process();
    if variant == 2 {
        return Ok(process.files.get(args.int(0))?.file.clone());
    }
    let mut text = Text::new();
    let path = Path { dirfd: AT_FDCWD, text: text.read(args.address(0)) };
    names::find(process, path, if variant == 1 { AT_SYMLINK_NOFOLLOW } else { 0 })
}

struct Name {
    text: Text,
    len: usize,
}

impl Name {
    fn read(from: Address) -> Result<Self> {
        let mut text = Text::new();
        let len = match text.read_any(from) {
            Ok(name) => name.len(),
            Err(Error(ENAMETOOLONG)) => return Err(Error(ERANGE)),
            Err(error) => return Err(error),
        };
        if len == 0 || len > NAME_LIMIT { Err(Error(ERANGE)) } else { Ok(Self { text, len }) }
    }

    fn bytes(&self) -> &[u8] {
        self.text.first(self.len)
    }
}

/// Which group of names a name belongs to. Every group has its own rules.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Group {
    /// For everybody who may use the contents of the file.
    User,
    /// For administrators of the whole machine. Nobody in a container is one.
    Trusted,
    Security,
    /// Permissions for single users. Only the ones that a mode can say, too.
    AccessList,
}

fn group_of(name: &[u8]) -> Result<Group> {
    Ok(match name {
        ACCESS_LIST | DEFAULT_ACCESS_LIST => Group::AccessList,
        _ if name.starts_with(b"user.") => Group::User,
        _ if name.starts_with(b"trusted.") => Group::Trusted,
        _ if name.starts_with(b"security.") => Group::Security,
        _ => return Err(Error(EOPNOTSUPP)),
    })
}

/// Fails if there is nothing behind the name of the group. Linux looks at the permissions first.
fn check_name(name: &[u8]) -> Result<()> {
    let is_group = [&b"user."[..], b"trusted.", b"security."].contains(&name);
    if is_group { Err(Error(EINVAL)) } else { Ok(()) }
}

/// May the process see attributes with this name?
fn may_read(who: &Process, file: &Location, name: &[u8]) -> Result<()> {
    match group_of(name)? {
        Group::User if !matches!(file.kind, Kind::File | Kind::Directory) => return Err(Error(ENODATA)),
        Group::User => who.may(file, R_OK)?,
        Group::Security => {}
        Group::Trusted | Group::AccessList => return Err(Error(ENODATA)),
    }
    check_name(name)
}

fn may_change(who: &Process, file: &Location, name: &[u8]) -> Result<()> {
    const STICKY: u32 = 0o1000;
    file.check_writable()?;
    match group_of(name)? {
        Group::User if !matches!(file.kind, Kind::File | Kind::Directory) => return Err(Error(EPERM)),
        Group::User => {
            let attributes = file.attributes(file.node)?;
            if file.kind == Kind::Directory && attributes.permissions & STICKY != 0 {
                names::may_configure(who, &attributes)?;
            }
            who.may(file, W_OK)?;
        }
        Group::Security if name == CAPABILITY && who.can(users::SETFCAP) => {}
        Group::Security | Group::Trusted => return Err(Error(EPERM)),
        Group::AccessList => names::may_configure(who, &file.attributes(file.node)?)?,
    }
    check_name(name)
}

pub fn set(thread: &'static Thread, variant: u32, args: &Args) -> Result<i64> {
    let file = find(thread, variant, args)?;
    let (value, size, flags) = (args.address(2)?, args.long(3) as u64, args.uint(4));
    file.check_writable()?;
    check_flags(flags, ONLY_NEW | ONLY_REPLACE)?;
    let name = Name::read(args.address(1)?)?;
    let name = name.bytes();
    if size > VALUE_LIMIT as u64 {
        return Err(Error(E2BIG));
    }
    let mut buffer = Buffer::new(size as usize)?;
    value.read_bytes(&mut buffer)?;
    let who = thread.process();
    may_change(who, &file, name)?;
    if group_of(name)? == Group::AccessList {
        return set_access_list(who, &file, name, &buffer);
    }
    if name == CAPABILITY && !is_capability(&buffer) {
        return Err(Error(EINVAL));
    }
    let rule = match flags {
        0 => Rule::Always,
        ONLY_NEW => Rule::IfNew,
        ONLY_REPLACE => Rule::IfThere,
        // Both together never work.
        _ => {
            file.read_extended(file.node, name, &mut [])?;
            return Err(Error(EEXIST));
        }
    };
    file.change_extended(file.node, name, Some(&buffer), rule, host::now(CLOCK_REALTIME))?;
    DONE
}

/// Is this what `setcap` writes? The upper byte of the first word is the version, and
/// every version has its own size.
fn is_capability(value: &[u8]) -> bool {
    match value {
        [_, _, _, 2, ..] => value.len() == 20,
        [_, _, _, 3, ..] => value.len() == 24,
        _ => false,
    }
}

/// Programs such as `cp` copy permissions as a list. If it only says what a mode can
/// say, it becomes the mode, as on Linux. There is no room for more.
fn set_access_list(who: &Process, file: &Location, name: &[u8], value: &[u8]) -> Result<i64> {
    let list = AccessList::read(value)?;
    if name == DEFAULT_ACCESS_LIST {
        return match list {
            AccessList::Empty => DONE, // There was none.
            _ if file.kind != Kind::Directory => Err(Error(EACCES)),
            _ => Err(Error(EOPNOTSUPP)),
        };
    }
    match list {
        AccessList::Empty => {}
        AccessList::Mode(mode) => {
            let special = file.attributes(file.node)?.permissions & 0o7000;
            names::change_mode(who, file, special | mode)?;
        }
        AccessList::More => return Err(Error(EOPNOTSUPP)),
    }
    DONE
}

/// What an access list says.
enum AccessList {
    Empty,
    /// Only permissions for the owner, the group and all others.
    Mode(u32),
    More,
}

impl AccessList {
    /// Reads one, and checks it like Linux: the owner comes first, then single users, the
    /// group, single groups, the mask, and all others. Single ones need a mask.
    fn read(value: &[u8]) -> Result<Self> {
        const VERSION: [u8; 4] = [2, 0, 0, 0];
        const OWNER: u8 = 1;
        const USER: u8 = 2;
        const GROUP: u8 = 4;
        const SINGLE_GROUP: u8 = 8;
        const MASK: u8 = 16;
        const OTHERS: u8 = 32;
        let (version, entries) = value.split_at_checked(4).ok_or(Error(EINVAL))?;
        if version != VERSION {
            return Err(Error(EOPNOTSUPP));
        }
        let (entries, rest) = entries.as_chunks::<8>();
        if !rest.is_empty() {
            return Err(Error(EINVAL));
        }
        if entries.is_empty() {
            return Ok(Self::Empty);
        }
        let mut mode = 0;
        let mut has_single = false;
        let mut before = 0;
        for &[tag, _, permissions, ..] in entries {
            let fits = match tag {
                OWNER => before == 0,
                USER => matches!(before, OWNER | USER),
                GROUP => matches!(before, OWNER | USER),
                SINGLE_GROUP | MASK => matches!(before, GROUP | SINGLE_GROUP),
                OTHERS => before == MASK || before == GROUP && !has_single,
                _ => false,
            };
            if !fits || permissions > 7 {
                return Err(Error(EINVAL));
            }
            has_single |= matches!(tag, USER | SINGLE_GROUP);
            if matches!(tag, OWNER | GROUP | OTHERS) {
                mode = mode << 3 | permissions as u32;
            }
            before = tag;
        }
        match before {
            OTHERS if entries.len() == 3 => Ok(Self::Mode(mode)),
            OTHERS => Ok(Self::More),
            _ => Err(Error(EINVAL)),
        }
    }
}

pub fn get(thread: &'static Thread, variant: u32, args: &Args) -> Result<i64> {
    let file = find(thread, variant, args)?;
    let name = Name::read(args.address(1)?)?;
    let name = name.bytes();
    may_read(thread.process(), &file, name)?;
    let (to, room) = (args.address(2)?, args.size(3).min(VALUE_LIMIT) as usize);
    let mut buffer = Buffer::new(room)?;
    let size = match file.read_extended(file.node, name, &mut buffer) {
        // A file system that has none answers as if this one was not there.
        Err(Error(EOPNOTSUPP)) => return Err(Error(ENODATA)),
        result => result?,
    };
    if room == 0 {
        return Ok(size as i64);
    }
    if size > room {
        return Err(Error(ERANGE));
    }
    to.write_bytes(&buffer[..size])?;
    Ok(size as i64)
}

pub fn list(thread: &'static Thread, variant: u32, args: &Args) -> Result<i64> {
    let file = find(thread, variant, args)?;
    let (to, room) = (args.address(1)?, args.size(2).min(LIST_LIMIT) as usize);
    let mut buffer = Buffer::new(room)?;
    let mut len = 0;
    file.list_extended(file.node, &mut |name| {
        if group_of(name) == Ok(Group::Trusted) {
            return;
        }
        if let Some(part) = buffer.get_mut(len..len + name.len() + 1) {
            part[..name.len()].copy_from_slice(name);
            part[name.len()] = 0;
        }
        len += name.len() + 1;
    })?;
    if room == 0 {
        return Ok(len as i64);
    }
    if len > room {
        return Err(Error(ERANGE));
    }
    to.write_bytes(&buffer[..len])?;
    Ok(len as i64)
}

pub fn remove(thread: &'static Thread, variant: u32, args: &Args) -> Result<i64> {
    let file = find(thread, variant, args)?;
    let name = Name::read(args.address(1)?)?;
    let name = name.bytes();
    may_change(thread.process(), &file, name)?;
    if group_of(name)? == Group::AccessList {
        return DONE; // There is none.
    }
    file.change_extended(file.node, name, None, Rule::IfThere, host::now(CLOCK_REALTIME))?;
    DONE
}
