//! The options of a socket that are a number. `setsockopt` changes them.
//!
//! Many of them only matter for real networks. The kernel keeps those as well,
//! because programs read back what they have set.

use crate::file_system::Time;
use core::sync::atomic::{AtomicI32, AtomicI64, Ordering::SeqCst};

/// Which values an option can have.
#[derive(Clone, Copy)]
pub enum Values {
    /// Everything but 0 becomes 1.
    Flag,
    /// Others fail with EINVAL.
    Between(i32, i32),
    /// The same, but -1 stands for the usual value, which is the first one.
    Usual(i32, i32),
    /// Only the lowest 8 bits count.
    Byte,
    All,
}

/// One option: its level and name in Linux, and what it is at first.
pub struct Description {
    pub level: i32,
    pub name: i32,
    pub first: i32,
    pub values: Values,
}

// The levels.
/// For numbers that a program sets in another way. It is not a level of Linux.
pub const OWN: i32 = i32::MIN;
pub const IP: i32 = 0;
pub const SOCKET: i32 = 1;
pub const TCP: i32 = 6;
pub const UDP: i32 = 17;
pub const IPV6: i32 = 41;

use Values::{All, Between, Byte, Flag, Usual};

macro_rules! options {
    ($($index:ident = $level:ident $name:literal, $first:literal, $values:expr;)*) => {
        #[allow(non_camel_case_types, clippy::upper_case_acronyms)]
        enum Index { $($index,)* COUNT }
        $(#[allow(dead_code)] pub const $index: usize = Index::$index as usize;)*
        const COUNT: usize = Index::COUNT as usize;
        pub static DESCRIPTIONS: [Description; COUNT] =
            [$(Description { level: $level, name: $name, first: $first, values: $values },)*];
    };
}

options! {
    // These mean something to the kernel.
    REUSE_ADDRESS = SOCKET 2, 0, Flag;
    REUSE_PORT = SOCKET 15, 0, Flag;
    BROADCAST = SOCKET 6, 0, Flag;
    PASS_CREDENTIALS = SOCKET 16, 0, Flag;
    PEEK_FROM = SOCKET 42, -1, All;
    ONLY_IPV6 = IPV6 26, 0, Flag;
    PACKET_INFO = IP 8, 0, Flag;
    PACKET_INFO6 = IPV6 49, 0, Flag;
    RECEIVE_TTL = IP 12, 0, Flag;
    RECEIVE_HOPS = IPV6 51, 0, Flag;
    // The first name of this option. BusyBox's ping6 still uses it.
    RECEIVE_HOPS_2292 = IPV6 8, 0, Flag;
    RECEIVE_TOS = IP 13, 0, Flag;
    RECEIVE_CLASS = IPV6 66, 0, Flag;
    RECEIVE_ERRORS = IP 11, 0, Flag;
    RECEIVE_ERRORS6 = IPV6 25, 0, Flag;
    TTL = IP 2, 64, Usual(1, 255);
    HOPS = IPV6 16, 64, Usual(0, 255);
    TOS = IP 1, 0, Byte;
    CLASS = IPV6 67, 0, Usual(0, 255);
    MULTICAST_TTL = IP 33, 1, Usual(0, 255);
    MULTICAST_HOPS = IPV6 18, 1, Usual(0, 255);
    MULTICAST_LOOP = IP 34, 1, Flag;
    MULTICAST_ALL = IP 49, 1, Between(0, 1);
    SEGMENT = TCP 2, 0, Between(0, 32767);
    // Numbers of interfaces. 0 means none.
    MULTICAST_INTERFACE = OWN 1, 0, All;
    MULTICAST_INTERFACE6 = OWN 2, 0, All;
    BOUND_INTERFACE = OWN 3, 0, All;
    // 0 for cubic, 1 for reno.
    CONGESTION = OWN 4, 0, All;
    // A bit for each type of message that a raw socket does not want.
    ICMP_FILTER = OWN 5, 0, All;

    // The rest does not.
    DEBUG = SOCKET 1, 0, Flag;
    DO_NOT_ROUTE = SOCKET 5, 0, Flag;
    KEEP_ALIVE = SOCKET 9, 0, Flag;
    URGENT_INLINE = SOCKET 10, 0, Flag;
    NO_CHECK = SOCKET 11, 0, Flag;
    PRIORITY = SOCKET 12, 0, All;
    PASS_SECURITY = SOCKET 34, 0, Flag;
    MARK = SOCKET 36, 0, All;
    REPORT_OVERFLOW = SOCKET 40, 0, Flag;
    NO_FCS = SOCKET 43, 0, Flag;
    LOCK_FILTER = SOCKET 44, 0, Flag;
    SELECT_ERROR_QUEUE = SOCKET 45, 0, Flag;
    BUSY_POLL = SOCKET 46, 0, Between(0, 0x7fff_ffff);
    PACING_RATE = SOCKET 47, -1, All;
    ZERO_COPY = SOCKET 60, 0, Between(0, 1);
    PASS_PIDFD = SOCKET 76, 0, Flag;

    NO_DELAY = TCP 1, 0, Flag;
    CORK = TCP 3, 0, Flag;
    KEEP_IDLE = TCP 4, 7200, Between(1, 32767);
    KEEP_INTERVAL = TCP 5, 75, Between(1, 32767);
    KEEP_COUNT = TCP 6, 9, Between(1, 127);
    SYN_COUNT = TCP 7, 6, Between(1, 127);
    LINGER2 = TCP 8, 60, All;
    DEFER_ACCEPT = TCP 9, 0, All;
    WINDOW_CLAMP = TCP 10, 0, All;
    QUICK_ACK = TCP 12, 1, Flag;
    THIN_TIMEOUTS = TCP 16, 0, Between(0, 1);
    USER_TIMEOUT = TCP 18, 0, Between(0, 0x7fff_ffff);
    FAST_OPEN = TCP 23, 0, Between(0, 0x7fff_ffff);
    TIMESTAMP_OFFSET = TCP 24, 0, All;
    NOT_SENT_LOW_WATER = TCP 25, 0, All;
    SAVE_SYN = TCP 27, 0, Between(0, 2);
    FAST_OPEN_CONNECT = TCP 30, 0, Between(0, 1);
    IN_QUEUE = TCP 36, 0, Between(0, 1);

    RECEIVE_OPTIONS = IP 6, 0, Flag;
    MTU_DISCOVER = IP 10, 1, Between(0, 5);
    FREE_BIND = IP 15, 0, Flag;
    MINIMUM_TTL = IP 21, 0, Between(0, 255);
    LATE_PORT = IP 24, 0, Flag;
    TRANSPARENT = IP 19, 0, Flag;

    MULTICAST_LOOP6 = IPV6 19, 1, Between(0, 1);
    MTU_DISCOVER6 = IPV6 23, 1, Between(0, 5);
    FREE_BIND6 = IPV6 78, 0, Flag;

    UDP_CORK = UDP 1, 0, Flag;
}

/// Each number stands on its own, so there is no lock.
#[repr(C)]
pub struct Options {
    numbers: [AtomicI32; COUNT],
    /// Seconds, or -1 if SO_LINGER is off.
    pub linger: AtomicI32,
    /// What the program asked for, or 0 for the usual size.
    pub send_buffer: AtomicI32,
    pub receive_buffer: AtomicI32,
    /// How much `poll` wants to see before it reports anything, SO_RCVLOWAT.
    pub low_water: AtomicI32,
    /// Which kind of time to pass with each packet: that option's number, or 0.
    pub timestamps: AtomicI32,
    /// How long to wait, or 0 for no limit.
    pub send_timeout: AtomicI64,
    pub receive_timeout: AtomicI64,
}

impl Options {
    pub fn new() -> Self {
        let mut index = 0;
        Self {
            numbers: [(); COUNT].map(|()| {
                index += 1;
                AtomicI32::new(DESCRIPTIONS[index - 1].first)
            }),
            linger: AtomicI32::new(-1),
            send_buffer: AtomicI32::new(0),
            receive_buffer: AtomicI32::new(0),
            low_water: AtomicI32::new(1),
            timestamps: AtomicI32::new(0),
            send_timeout: AtomicI64::new(0),
            receive_timeout: AtomicI64::new(0),
        }
    }

    pub fn get(&self, option: usize) -> i32 {
        self.numbers[option].load(SeqCst)
    }

    pub fn has(&self, option: usize) -> bool {
        self.get(option) > 0
    }

    pub fn set(&self, option: usize, value: i32) {
        self.numbers[option].store(value, SeqCst);
    }

    /// The options that a connection gets from the socket that accepted it.
    pub fn copy_from(&self, other: &Options) {
        for (to, from) in self.numbers.iter().zip(&other.numbers) {
            to.store(from.load(SeqCst), SeqCst);
        }
        self.set(PRIORITY, 0);
        let small = |options: &'_ Options| {
            [
                &options.linger,
                &options.send_buffer,
                &options.receive_buffer,
                &options.low_water,
                &options.timestamps,
            ]
            .map(|number| number.load(SeqCst))
        };
        let [linger, send_buffer, receive_buffer, low_water, timestamps] = small(other);
        self.linger.store(linger, SeqCst);
        self.send_buffer.store(send_buffer, SeqCst);
        self.receive_buffer.store(receive_buffer, SeqCst);
        self.low_water.store(low_water, SeqCst);
        self.timestamps.store(timestamps, SeqCst);
        self.send_timeout.store(other.send_timeout.load(SeqCst), SeqCst);
        self.receive_timeout.store(other.receive_timeout.load(SeqCst), SeqCst);
    }

    /// How long a call may wait. `None` means for ever.
    pub fn timeout(&self, for_sending: bool) -> Option<Time> {
        let timeout = if for_sending { &self.send_timeout } else { &self.receive_timeout };
        Some(timeout.load(SeqCst)).filter(|&timeout| timeout > 0)
    }
}
