//! Who a process is: its user, its groups and its capabilities.
//!
//! The rules are Linux's, down to the order of the checks (kernel/sys.c and
//! security/commoncap.c there). tests/guest/users.c and capabilities.c try them.
//! On Linux every thread has its own user. Here all threads of a process share
//! one, which is what C libraries make of it anyway.
//!
//! A change either works as a whole or not at all: the callers change a copy, and
//! store it when everything was allowed.

use crate::abi::{EINVAL, EPERM, R_OK, W_OK, X_OK};
use crate::file_system::{Attributes, Kind};
use crate::{Error, Result};

/// The most groups that a user can be in, besides the main one. Linux allows
/// 65,536, but nobody has more than a dozen.
pub const MAX_GROUPS: usize = 32;

/// As an argument of a call: leave this one as it is.
const KEEP: u32 = u32::MAX;

// Capabilities are the parts that the power of an administrator consists of.
pub const CHOWN: u32 = 0;
pub const DAC_OVERRIDE: u32 = 1;
pub const DAC_READ_SEARCH: u32 = 2;
pub const FOWNER: u32 = 3;
pub const FSETID: u32 = 4;
pub const KILL: u32 = 5;
pub const SETGID: u32 = 6;
pub const SETUID: u32 = 7;
pub const SETPCAP: u32 = 8;
const LINUX_IMMUTABLE: u32 = 9;
#[allow(dead_code)] // For whoever opens raw sockets.
pub const NET_RAW: u32 = 13;
pub const IPC_LOCK: u32 = 14;
pub const IPC_OWNER: u32 = 15;
pub const SYS_CHROOT: u32 = 18;
pub const SYS_PTRACE: u32 = 19;
pub const SYS_ADMIN: u32 = 21;
pub const SYS_NICE: u32 = 23;
pub const SYS_RESOURCE: u32 = 24;
pub const MKNOD: u32 = 27;
/// Giving a program capabilities, with `security.capability`.
pub const SETFCAP: u32 = 31;
const MAC_OVERRIDE: u32 = 32;
/// The last one that Linux knows.
pub const LAST_CAPABILITY: u32 = 40;

const fn set(capabilities: &[u32]) -> u64 {
    let mut set = 0;
    let mut index = 0;
    while index < capabilities.len() {
        set |= 1 << capabilities[index];
        index += 1;
    }
    set
}

pub const ALL: u64 = (1 << (LAST_CAPABILITY + 1)) - 1;

/// Those that go with the user who counts for files.
const FOR_FILES: u64 =
    set(&[CHOWN, MKNOD, DAC_OVERRIDE, DAC_READ_SEARCH, FOWNER, FSETID, LINUX_IMMUTABLE, MAC_OVERRIDE]);

// `secure_bits` switch off the special role of user 0. The bit after each of
// them locks it.
/// Programs that user 0 starts get no capabilities for that.
const NO_ROOT: u32 = 1;
/// Changing the user does not change the capabilities.
const NO_SETUID_FIXUP: u32 = 1 << 2;
/// Giving up user 0 does not give up the capabilities. The start of a program
/// resets this.
pub const KEEP_CAPABILITIES: u32 = 1 << 4;
const NO_AMBIENT_RAISE: u32 = 1 << 6;
const SECURE_BITS: u32 = 0b0101_0101;
const SECURE_LOCKS: u32 = SECURE_BITS << 1;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct User {
    /// Who started the program.
    pub uid: u32,
    pub gid: u32,
    /// Who the program acts as. Differs for programs with the set-user-ID bit.
    pub euid: u32,
    pub egid: u32,
    /// Who it may become again.
    pub suid: u32,
    pub sgid: u32,
    /// Who counts for files. Follows `euid`, unless `setfsuid` changes it.
    pub fsuid: u32,
    pub fsgid: u32,
    /// Sorted, as Linux shows them.
    groups: [u32; MAX_GROUPS],
    groups_count: u32,
    pub secure_bits: u32,
    /// The capabilities that count at the moment.
    pub effective: u64,
    /// Those that the program may make effective.
    pub permitted: u64,
    /// Those that a program started from here can get.
    pub inheritable: u64,
    /// The most that a program started from here can get.
    pub bounding: u64,
    /// Those that every program started from here gets.
    pub ambient: u64,
    /// Starting a program never gives more rights. Cannot be undone.
    pub no_new_privileges: bool,
}

/// The host, when it creates files in a container.
pub const ADMINISTRATOR: User = User {
    uid: 0,
    gid: 0,
    euid: 0,
    egid: 0,
    suid: 0,
    sgid: 0,
    fsuid: 0,
    fsgid: 0,
    groups: [0; MAX_GROUPS],
    groups_count: 0,
    secure_bits: 0,
    effective: ALL,
    permitted: ALL,
    inheritable: 0,
    bounding: ALL,
    ambient: 0,
    no_new_privileges: false,
};

/// For an empty place in a static array: all bytes are zero. This user has no rights.
pub const NOBODY: User = User { effective: 0, permitted: 0, bounding: 0, ..ADMINISTRATOR };

fn check(is_allowed: bool) -> Result<()> {
    if is_allowed { Ok(()) } else { Err(Error(EPERM)) }
}

impl User {
    /// Who a program runs as that the host starts, with these capabilities at most.
    pub fn new(uid: u32, gid: u32, groups: &[u32], capabilities: u64) -> Self {
        let held = if uid == 0 { capabilities } else { 0 };
        let mut user = Self {
            uid,
            gid,
            euid: uid,
            egid: gid,
            suid: uid,
            sgid: gid,
            fsuid: uid,
            fsgid: gid,
            effective: held,
            permitted: held,
            bounding: capabilities,
            ..ADMINISTRATOR
        };
        user.store_groups(&groups[..groups.len().min(MAX_GROUPS)]);
        user
    }

    pub fn groups(&self) -> &[u32] {
        &self.groups[..self.groups_count as usize]
    }

    fn store_groups(&mut self, groups: &[u32]) {
        self.groups[..groups.len()].copy_from_slice(groups);
        self.groups[..groups.len()].sort_unstable();
        self.groups_count = groups.len() as u32;
    }

    /// Is this capability effective?
    #[inline(always)]
    pub fn can(&self, capability: u32) -> bool {
        self.effective >> capability & 1 != 0
    }

    pub fn has_group(&self, group: u32) -> bool {
        self.fsgid == group || self.groups().contains(&group)
    }

    /// May files that give the rights of this group come from this user?
    pub fn is_in_group(&self, group: u32) -> bool {
        self.has_group(group) || self.can(FSETID)
    }

    /// Whoever has started a program that runs with the rights of its owner. `access` is about
    /// what they may do.
    pub fn behind(&self) -> Self {
        let mut user = Self { fsuid: self.uid, fsgid: self.gid, ..*self };
        if self.secure_bits & NO_SETUID_FIXUP == 0 {
            user.effective = if self.uid == 0 { self.permitted } else { 0 };
        }
        user
    }

    /// May the user do this with a file?
    pub fn allows(&self, attributes: &Attributes, access: i32) -> bool {
        let bits = attributes.permissions;
        let shift = if attributes.owner == self.fsuid {
            6
        } else if self.has_group(attributes.group) {
            3
        } else {
            0
        };
        if access & !((bits >> shift & 7) as i32) == 0 {
            return true;
        }
        if attributes.kind == Kind::Directory {
            return self.can(DAC_OVERRIDE) || access & W_OK == 0 && self.can(DAC_READ_SEARCH);
        }
        // Not even an administrator can run a file that nobody may run.
        let is_possible = access & X_OK == 0 || bits & 0o111 != 0;
        is_possible && self.can(DAC_OVERRIDE) || access == R_OK && self.can(DAC_READ_SEARCH)
    }

    /// May this user send signals to a process of the other one?
    pub fn may_signal(&self, other: &Self) -> bool {
        self.can(KILL) || [self.euid, self.uid].iter().any(|id| [other.suid, other.uid].contains(id))
    }

    /// Does the program act as somebody else than who started it?
    pub fn has_borrowed_rights(&self) -> bool {
        self.euid != self.uid || self.egid != self.gid
    }

    /// Is the other one this user in every respect? Then a process of the other one
    /// belongs to this user alone.
    pub fn is_same_as(&self, other: &Self) -> bool {
        [other.uid, other.euid, other.suid] == [self.uid; 3]
            && [other.gid, other.egid, other.sgid] == [self.gid; 3]
    }

    /// May this user change how a process of the other one is scheduled?
    pub fn may_schedule(&self, other: &Self) -> bool {
        self.euid == other.euid || self.euid == other.uid || self.can(SYS_NICE)
    }

    // --- Changing the user ----------------------------------------------------

    pub fn set_uid(&mut self, uid: u32) -> Result<()> {
        if uid == KEEP {
            return Err(Error(EINVAL));
        }
        let before = *self;
        if self.can(SETUID) {
            self.uid = uid;
            self.suid = uid;
        } else {
            check(uid == self.uid || uid == self.suid)?;
        }
        self.euid = uid;
        self.follow_uids(&before);
        Ok(())
    }

    pub fn set_real_and_effective_uid(&mut self, real: u32, effective: u32) -> Result<()> {
        let before = *self;
        let is_free = self.can(SETUID);
        if real != KEEP {
            check(is_free || real == before.uid || real == before.euid)?;
            self.uid = real;
        }
        if effective != KEEP {
            check(is_free || [before.uid, before.euid, before.suid].contains(&effective))?;
            self.euid = effective;
        }
        if real != KEEP || effective != KEEP && effective != before.uid {
            self.suid = self.euid;
        }
        self.follow_uids(&before);
        Ok(())
    }

    /// Returns whether anything changed.
    pub fn set_all_uids(&mut self, real: u32, effective: u32, saved: u32) -> Result<bool> {
        let before = *self;
        let stays = |new: u32, old: u32| new == KEEP || new == old;
        if stays(real, self.uid)
            && stays(effective, self.euid)
            && stays(effective, self.fsuid)
            && stays(saved, self.suid)
        {
            return Ok(false);
        }
        let is_known = |id: u32| id == KEEP || [before.uid, before.euid, before.suid].contains(&id);
        check(self.can(SETUID) || is_known(real) && is_known(effective) && is_known(saved))?;
        for (field, new) in [(&mut self.uid, real), (&mut self.euid, effective), (&mut self.suid, saved)] {
            if new != KEEP {
                *field = new;
            }
        }
        self.follow_uids(&before);
        Ok(true)
    }

    /// Changes who counts for files, if that is allowed. There is no error.
    pub fn set_file_uid(&mut self, uid: u32) {
        if uid == KEEP || !(self.can(SETUID) || [self.uid, self.euid, self.suid, self.fsuid].contains(&uid)) {
            return;
        }
        if self.secure_bits & NO_SETUID_FIXUP == 0 {
            match (self.fsuid == 0, uid == 0) {
                (true, false) => self.effective &= !FOR_FILES,
                (false, true) => self.effective |= self.permitted & FOR_FILES,
                _ => {}
            }
        }
        self.fsuid = uid;
    }

    /// What else changes with the user.
    fn follow_uids(&mut self, before: &Self) {
        self.fsuid = self.euid;
        if self.secure_bits & NO_SETUID_FIXUP != 0 {
            return;
        }
        let has_root = |user: &Self| [user.uid, user.euid, user.suid].contains(&0);
        if has_root(before) && !has_root(self) {
            if self.secure_bits & KEEP_CAPABILITIES == 0 {
                self.permitted = 0;
                self.effective = 0;
            }
            self.ambient = 0;
        }
        match (before.euid == 0, self.euid == 0) {
            (true, false) => self.effective = 0,
            (false, true) => self.effective = self.permitted,
            _ => {}
        }
    }

    // --- Changing the groups ---------------------------------------------------

    pub fn set_gid(&mut self, gid: u32) -> Result<()> {
        if gid == KEEP {
            return Err(Error(EINVAL));
        }
        if self.can(SETGID) {
            self.gid = gid;
            self.sgid = gid;
        } else {
            check(gid == self.gid || gid == self.sgid)?;
        }
        self.egid = gid;
        self.fsgid = gid;
        Ok(())
    }

    pub fn set_real_and_effective_gid(&mut self, real: u32, effective: u32) -> Result<()> {
        let before = *self;
        let is_free = self.can(SETGID);
        if real != KEEP {
            check(is_free || real == before.gid || real == before.egid)?;
            self.gid = real;
        }
        if effective != KEEP {
            check(is_free || [before.gid, before.egid, before.sgid].contains(&effective))?;
            self.egid = effective;
        }
        if real != KEEP || effective != KEEP && effective != before.gid {
            self.sgid = self.egid;
        }
        self.fsgid = self.egid;
        Ok(())
    }

    /// Returns whether anything changed.
    pub fn set_all_gids(&mut self, real: u32, effective: u32, saved: u32) -> Result<bool> {
        let before = *self;
        let stays = |new: u32, old: u32| new == KEEP || new == old;
        if stays(real, self.gid)
            && stays(effective, self.egid)
            && stays(effective, self.fsgid)
            && stays(saved, self.sgid)
        {
            return Ok(false);
        }
        let is_known = |id: u32| id == KEEP || [before.gid, before.egid, before.sgid].contains(&id);
        check(self.can(SETGID) || is_known(real) && is_known(effective) && is_known(saved))?;
        for (field, new) in [(&mut self.gid, real), (&mut self.egid, effective), (&mut self.sgid, saved)] {
            if new != KEEP {
                *field = new;
            }
        }
        self.fsgid = self.egid;
        Ok(true)
    }

    /// Changes the group that counts for files, if that is allowed. There is no
    /// error.
    pub fn set_file_gid(&mut self, gid: u32) {
        if gid != KEEP && (self.can(SETGID) || [self.gid, self.egid, self.sgid, self.fsgid].contains(&gid)) {
            self.fsgid = gid;
        }
    }

    /// The caller has checked that this is allowed.
    pub fn set_groups(&mut self, groups: &[u32]) -> Result<()> {
        if groups.len() > MAX_GROUPS || groups.contains(&KEEP) {
            return Err(Error(EINVAL));
        }
        self.store_groups(groups);
        Ok(())
    }

    // --- Changing capabilities --------------------------------------------------

    pub fn set_capabilities(&mut self, effective: u64, permitted: u64, inheritable: u64) -> Result<()> {
        let is_part = |part: u64, whole: u64| part & !whole == 0;
        check(self.can(SETPCAP) || is_part(inheritable, self.inheritable | self.permitted))?;
        check(is_part(inheritable, self.inheritable | self.bounding))?;
        check(is_part(permitted, self.permitted) && is_part(effective, permitted))?;
        self.effective = effective;
        self.permitted = permitted;
        self.inheritable = inheritable;
        self.ambient &= permitted & inheritable;
        Ok(())
    }

    /// Takes one out of the bounding set, for good.
    pub fn drop_from_bounding(&mut self, capability: u64) -> Result<()> {
        check(self.can(SETPCAP))?;
        if capability > LAST_CAPABILITY as u64 {
            return Err(Error(EINVAL));
        }
        self.bounding &= !(1 << capability);
        Ok(())
    }

    /// The capability has to exist.
    pub fn raise_ambient(&mut self, capability: u64) -> Result<()> {
        let bit = 1 << capability;
        check(self.permitted & self.inheritable & bit != 0 && self.secure_bits & NO_AMBIENT_RAISE == 0)?;
        self.ambient |= bit;
        Ok(())
    }

    pub fn set_secure_bits(&mut self, bits: u64) -> Result<()> {
        let known = (SECURE_BITS | SECURE_LOCKS) as u64;
        let locked = (self.secure_bits & SECURE_LOCKS) >> 1;
        check(bits & !known == 0)?;
        let bits = bits as u32;
        // What is locked stays as it is, and so do the locks.
        check(bits & SECURE_LOCKS & self.secure_bits == self.secure_bits & SECURE_LOCKS)?;
        check((bits ^ self.secure_bits) & locked == 0)?;
        check(self.can(SETPCAP))?;
        self.secure_bits = bits;
        Ok(())
    }

    pub fn keep_capabilities(&mut self, keep: bool) -> Result<()> {
        check(self.secure_bits & KEEP_CAPABILITIES << 1 == 0)?;
        self.secure_bits &= !KEEP_CAPABILITIES;
        if keep {
            self.secure_bits |= KEEP_CAPABILITIES;
        }
        Ok(())
    }

    // --- Starting programs --------------------------------------------------------

    /// Who a program runs as that this user starts, and whether it has other rights
    /// than its caller (`AT_SECURE`). `set_uid` and `set_gid` are the owner of the
    /// file, if it has these bits. `file` is what `setcap` gave to the file.
    pub fn for_program(
        &self,
        set_uid: Option<u32>,
        set_gid: Option<u32>,
        file: Option<FileCapabilities>,
    ) -> Result<(Self, bool)> {
        let mut new = *self;
        if !self.no_new_privileges {
            new.euid = set_uid.unwrap_or(self.euid);
            new.egid = set_gid.unwrap_or(self.egid);
        }
        // From here on, as compared to who started the program: `su` without the bit
        // counts too.
        let is_other = new.euid != self.uid || new.egid != self.gid;
        let FileCapabilities { permitted, inheritable, mut is_effective } = file.unwrap_or_default();
        new.permitted = self.bounding & permitted | self.inheritable & inheritable;
        // Such a program counts on having them all.
        check(!is_effective || permitted & !new.permitted == 0)?;
        // For a program that would only run as an administrator because of its owner, the
        // capabilities of the file are enough.
        let is_enough = file.is_some() && new.uid != 0 && new.euid == 0;
        if self.secure_bits & NO_ROOT == 0 && !is_enough {
            if new.euid == 0 || new.uid == 0 {
                new.permitted = self.bounding | self.inheritable;
            }
            is_effective |= new.euid == 0;
        }
        let gains = new.permitted & !self.permitted != 0;
        if self.no_new_privileges && (is_other || gains) {
            new.euid = new.uid;
            new.egid = new.gid;
            new.permitted &= self.permitted;
        }
        new.suid = new.euid;
        new.fsuid = new.euid;
        new.sgid = new.egid;
        new.fsgid = new.egid;
        if is_other || file.is_some() {
            new.ambient = 0;
        }
        new.permitted |= new.ambient;
        new.effective = if is_effective { new.permitted } else { new.ambient };
        new.secure_bits &= !KEEP_CAPABILITIES;
        let is_secure = is_other || new.uid != 0 && (is_effective || new.permitted & !new.ambient != 0);
        Ok((new, is_secure))
    }
}

/// The capabilities that a program file has, from its attribute `security.capability`.
#[derive(Clone, Copy, Default)]
pub struct FileCapabilities {
    permitted: u64,
    inheritable: u64,
    /// The program has them from the start, and need not know about them.
    is_effective: bool,
}

impl FileCapabilities {
    /// The longest form.
    pub const SIZE: usize = 24;

    /// Reads what `setcap` writes. The upper byte of the first word is the version, and
    /// every version has its own size. The last word of version 3 is the user who counts as
    /// the administrator where that was written.
    pub fn parse(value: &[u8]) -> Option<Self> {
        let word = |index: usize| {
            let bytes = value.get(4 * index..4 * index + 4)?;
            Some(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
        };
        let first = word(0)?;
        match (first >> 24, value.len()) {
            (2, 20) => {}
            (3, 24) if word(5) == Some(0) => {}
            _ => return None,
        }
        let set = |index| Some((word(index)? as u64 | (word(index + 2)? as u64) << 32) & ALL);
        Some(Self { permitted: set(1)?, inheritable: set(2)?, is_effective: first & 1 != 0 })
    }
}
