//! What processes and threads have set about themselves, besides their files, their
//! signals and their user: limits, names, priorities and the like.
//!
//! Most of it only has to be remembered, because programs read back what they set.
//! Whoever creates a process, a thread or starts a program calls the function here
//! that says what the new one gets.

use crate::program::SHARED_WINDOW;
use crate::users;

/// The limits of `setrlimit`, by their numbers on Linux.
pub mod limit {
    #![allow(dead_code)] // Each is for the part that keeps to it.
    pub const CPU: usize = 0;
    pub const FILE_SIZE: usize = 1;
    pub const DATA: usize = 2;
    pub const STACK: usize = 3;
    pub const CORE: usize = 4;
    pub const PROCESSES: usize = 6;
    pub const FILES: usize = 7;
    pub const LOCKED_MEMORY: usize = 8;
    pub const ADDRESSES: usize = 9;
    pub const PENDING_SIGNALS: usize = 11;
    pub const QUEUES: usize = 12;
    pub const NICE: usize = 13;
    pub const REAL_TIME: usize = 14;
    pub const COUNT: usize = 16;
}

/// The first one counts. The process may raise it up to the second one.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Limit {
    pub soft: u64,
    pub hard: u64,
}

const UNLIMITED: Limit = Limit { soft: u64::MAX, hard: u64::MAX };

/// What a container gets from Docker, except for the addresses. There are only 3 GB of them
/// here, and it is good to say so: MariaDB, Node and .NET reserve many more if they believe
/// that they can, and then fail. With this limit, they do with less.
const DEFAULT_LIMITS: [Limit; limit::COUNT] = {
    let mut limits = [UNLIMITED; limit::COUNT];
    limits[limit::ADDRESSES] = Limit { soft: SHARED_WINDOW as u64, hard: u64::MAX };
    limits[limit::STACK] = Limit { soft: 8 << 20, hard: u64::MAX };
    limits[limit::FILES] = Limit { soft: 1024, hard: 524_288 };
    limits[limit::LOCKED_MEMORY] = Limit { soft: 8 << 20, hard: 8 << 20 };
    limits[limit::PENDING_SIGNALS] = Limit { soft: 15_000, hard: 15_000 };
    limits[limit::QUEUES] = Limit { soft: 819_200, hard: 819_200 };
    limits[limit::NICE] = Limit { soft: 0, hard: 0 };
    limits[limit::REAL_TIME] = Limit { soft: 0, hard: 0 };
    limits
};

/// What all threads of a process share.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ProcessSettings {
    pub limits: [Limit; limit::COUNT],
    pub personality: u32,
    /// May others of the same user look at its memory? If not, its files in `/proc`
    /// belong to the administrator.
    pub is_dumpable: bool,
    /// Orphans below it become its children, and not those of process 1.
    pub adopts_orphans: bool,
    // Only remembered: no huge pages, no memory that is both written and run, and
    // merging pages that are equal.
    pub no_huge_pages: bool,
    pub written_code: u32,
    pub merges_memory: bool,
    /// How much more or less likely it is than others to be ended when there is not enough
    /// memory, from -1000 to 1000. Children get it too.
    pub victim_value: i16,
}

impl ProcessSettings {
    /// For an empty place in a static array: all bytes are zero, because the module would
    /// be larger otherwise.
    pub const EMPTY: Self = unsafe { core::mem::zeroed() };

    pub const NEW: Self = Self {
        limits: DEFAULT_LIMITS,
        personality: 0,
        is_dumpable: true,
        adopts_orphans: false,
        no_huge_pages: false,
        written_code: 0,
        merges_memory: false,
        victim_value: 0,
    };

    /// For the child of a `fork`.
    pub fn for_child(&self) -> Self {
        Self { adopts_orphans: false, ..*self }
    }

    /// For a new program in the same process. `is_private` says that others must not
    /// see what it does.
    pub fn for_program(&self, is_private: bool) -> Self {
        Self { is_dumpable: !is_private, ..*self }
    }
}

/// The scheduling policies of Linux.
pub mod policy {
    pub const NORMAL: u8 = 0;
    pub const FIRST_IN_FIRST_OUT: u8 = 1;
    pub const ROUND_ROBIN: u8 = 2;
    pub const BATCH: u8 = 3;
    pub const IDLE: u8 = 5;
    pub const DEADLINE: u8 = 6;
}

/// How many processors programs see. The browser spreads the workers over the real
/// ones by itself.
pub const PROCESSORS: u32 = 4;

/// What belongs to a single thread, as on Linux.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ThreadSettings {
    /// As `ps` shows it. The rest is zeros, and the last byte always is.
    pub name: [u8; 16],
    /// Which processors it may use, one bit for each.
    pub processors: u32,
    /// From -20 to 19. Nice programs have high numbers.
    pub nice: i8,
    pub policy: u8,
    /// Children get the normal policy.
    pub resets_on_fork: bool,
    pub io_priority: u16,
    /// How much later a wait may end, in nanoseconds.
    pub timer_slack: u64,
    pub default_timer_slack: u64,
    /// The signal that it gets when its parent ends, or 0.
    pub signal_of_parent: i32,
    /// Only remembered: the value of `PR_MCE_KILL`.
    pub memory_errors: u8,
    /// The address of the list of its locks, or 0. See `futex::leave_locks`.
    pub locks: u32,
}

pub const MEMORY_ERRORS_DEFAULT: u8 = 2;

impl ThreadSettings {
    /// For an empty place in a static array.
    pub const EMPTY: Self = unsafe { core::mem::zeroed() };

    pub const NEW: Self = Self {
        name: [0; 16],
        processors: (1 << PROCESSORS) - 1,
        nice: 0,
        policy: policy::NORMAL,
        resets_on_fork: false,
        io_priority: 0,
        timer_slack: 50_000,
        default_timer_slack: 50_000,
        signal_of_parent: 0,
        memory_errors: MEMORY_ERRORS_DEFAULT,
        locks: 0,
    };

    /// For a thread that this one starts, in the same process or in a new one.
    pub fn for_child(&self) -> Self {
        let mut child =
            Self { signal_of_parent: 0, default_timer_slack: self.timer_slack, locks: 0, ..*self };
        if self.resets_on_fork {
            child.resets_on_fork = false;
            child.nice = child.nice.max(0);
        }
        child
    }

    /// For a new program that runs on this thread. `path` is what `execve` was called
    /// with.
    pub fn for_program(&self, path: &[u8], has_other_rights: bool) -> Self {
        let mut new = Self { timer_slack: self.default_timer_slack, locks: 0, ..*self };
        if has_other_rights {
            new.signal_of_parent = 0;
        }
        new.set_name(path.rsplit(|&byte| byte == b'/').next().unwrap_or(path));
        new
    }

    /// Longer names are cut off.
    pub fn set_name(&mut self, name: &[u8]) {
        let len = name.iter().position(|&byte| byte == 0).unwrap_or(name.len()).min(15);
        self.name = [0; 16];
        self.name[..len].copy_from_slice(&name[..len]);
    }

    /// The processor that the thread runs on, as far as it can tell. It always gives
    /// the same answer, because programs keep data for each processor.
    pub fn processor(&self, thread: usize) -> u32 {
        let allowed = (0..PROCESSORS).filter(|processor| self.processors >> processor & 1 != 0);
        let count = self.processors.count_ones().max(1);
        allowed.into_iter().nth(thread % count as usize).unwrap_or(0)
    }
}

/// Changing the user has effects besides those in [`users`]: the process becomes
/// private, and forgets the signal for the end of its parent.
pub fn is_change_of_rights(before: &users::User, after: &users::User) -> bool {
    before.euid != after.euid
        || before.egid != after.egid
        || before.fsuid != after.fsuid
        || before.fsgid != after.fsgid
        || after.permitted & !before.permitted != 0
}
