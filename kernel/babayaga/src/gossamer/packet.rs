//! What was sent and not received yet: packets, and queues of them.
//!
//! A packet is one block of memory with a header and data. A datagram is one
//! packet. A stream is a queue of packets too, but there the borders between them
//! mean nothing: small pieces go into the last packet for as long as they fit.
//! Blocks are used again right after they were read, while they are still in the
//! processor's cache. That makes this faster than one large ring for each
//! direction, and an idle connection needs hardly any memory.

use super::address::Endpoint;
use super::shared::{List, Shared};
use super::{garbage, unix};
use crate::file_system::{Input, Time};
use crate::files::OpenFile;
use crate::sync::Lock;
use crate::{Result, heap};
use core::ptr::{self, NonNull};
use core::slice::{from_raw_parts, from_raw_parts_mut};

/// The sizes of the blocks that streams use.
const SMALL_BLOCK: usize = 4096;
const LARGE_BLOCK: usize = 256 << 10;

/// What Linux counts for a packet besides its data.
const OVERHEAD: usize = 256 + 320;

/// Who sent something, in the layout of Linux's `struct ucred`.
#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Credentials {
    pub pid: i32,
    pub uid: u32,
    pub gid: u32,
}

impl Credentials {
    /// What Linux reports if the sender is not known.
    pub const NOBODY: Self = Self { pid: 0, uid: 65534, gid: 65534 };
}

/// What comes with the data.
#[repr(C)]
pub struct About {
    /// Where an IP packet comes from, and where it went to.
    pub from: Endpoint,
    pub to: Endpoint,
    /// The name of the Unix socket that sent it, if it has one.
    pub sender: Option<Shared<unix::Name>>,
    pub credentials: Option<Credentials>,
    pub files: Files,
    pub time: Time,
    /// How many routers an IP packet may pass, and how important it is. `None` leaves it to
    /// the options of the socket.
    pub hops: Option<u8>,
    pub class: Option<u8>,
    /// For a packet that did not arrive: why.
    pub error: i32,
    /// This is the one byte that was sent with MSG_OOB. See `End::urgent`.
    pub is_urgent: bool,
}

impl About {
    pub const NOTHING: Self = Self {
        from: Endpoint::NONE4,
        to: Endpoint::NONE4,
        sender: None,
        credentials: None,
        files: Files::NONE,
        time: 0,
        hops: None,
        class: None,
        error: 0,
        is_urgent: false,
    };

    /// Can more data go into the same packet of a stream?
    fn is_nothing(&self) -> bool {
        self.credentials.is_none() && self.files.count() == 0 && !self.is_urgent
    }

    /// The same once more, for MSG_PEEK.
    pub fn again(&self) -> Result<About> {
        let Self { from, to, credentials, time, hops, class, error, is_urgent, .. } = *self;
        let (sender, files) = (self.sender.clone(), self.files.again()?);
        Ok(About { from, to, sender, credentials, files, time, hops, class, error, is_urgent })
    }
}

/// Open files on their way to another process.
#[repr(transparent)]
pub struct Files(List<&'static OpenFile>);

impl Files {
    pub const NONE: Self = Self(List::EMPTY);

    pub fn count(&self) -> usize {
        self.0.len()
    }

    /// Takes over the caller's use of the file, also if this fails.
    pub fn add(&mut self, file: &'static OpenFile) -> Result<()> {
        self.0.push(file).inspect_err(|_| file.release())
    }

    /// The next file, with its use.
    pub fn take_first(&mut self) -> Option<&'static OpenFile> {
        self.0.pop()
    }

    pub fn iter(&self) -> impl Iterator<Item = &'static OpenFile> {
        self.0.iter().copied()
    }

    /// The same files once more, for MSG_PEEK.
    pub fn again(&self) -> Result<Files> {
        if self.count() > 0 {
            garbage::note_taken();
        }
        let mut files = Files::NONE;
        self.0.iter().try_for_each(|file| files.add(file.share()))?;
        Ok(files)
    }

    pub fn take(&mut self) -> Files {
        if self.count() > 0 {
            garbage::note_taken();
        }
        Files(self.0.take())
    }
}

/// Files that nobody received.
#[repr(C)]
struct Unwanted {
    files: List<&'static OpenFile>,
    /// Is a thread closing them?
    is_busy: bool,
}

/// Closing one of these files can throw away packets with more files, and so on
/// without a limit. The kernel's stack is small, so all of them go into one list,
/// and whoever comes first closes them one after the other. This must not run
/// while the caller holds the lock of a socket.
impl Drop for Files {
    fn drop(&mut self) {
        static UNWANTED: Lock<Unwanted> = Lock::new(Unwanted { files: List::EMPTY, is_busy: false });
        if self.count() == 0 {
            return;
        }
        let mut unwanted = UNWANTED.lock();
        while self.count() > 0 {
            self.0.pass_to(&mut unwanted.files);
        }
        if unwanted.is_busy {
            return;
        }
        unwanted.is_busy = true;
        while let Some(file) = unwanted.files.pop() {
            drop(unwanted);
            file.release();
            unwanted = UNWANTED.lock();
        }
        unwanted.is_busy = false;
    }
}

unsafe impl Send for Unwanted {}

/// One packet. When this goes away, so does the memory.
#[repr(transparent)]
pub struct Packet(NonNull<Header>);

#[repr(C)]
pub struct Header {
    next: *mut Header,
    /// The size of the block, with this header.
    size: usize,
    /// Which part of the data was written, and not read yet.
    start: usize,
    end: usize,
    pub about: About,
}

const HEADER: usize = size_of::<Header>();

impl Header {
    fn memory(&self) -> *mut u8 {
        unsafe { ptr::from_ref(self).add(1).cast_mut().cast() }
    }

    /// What is left to read.
    pub fn data(&self) -> &[u8] {
        unsafe { from_raw_parts(self.memory().add(self.start), self.len()) }
    }

    pub fn data_mut(&mut self) -> &mut [u8] {
        unsafe { from_raw_parts_mut(self.memory().add(self.start), self.len()) }
    }

    pub fn len(&self) -> usize {
        self.end - self.start
    }

    /// Makes the data longer. Returns where the caller has to write the new part.
    pub fn extend(&mut self, len: usize) -> *mut u8 {
        debug_assert!(len <= self.room());
        self.end += len;
        unsafe { self.memory().add(self.end - len) }
    }

    fn room(&self) -> usize {
        self.size - HEADER - self.end
    }

    /// Adds data behind what is there. The caller makes sure that it fits.
    pub fn fill(&mut self, from: &mut dyn Input, len: usize) -> Result<()> {
        debug_assert!(len <= self.room());
        from.read(unsafe { from_raw_parts_mut(self.memory().add(self.end), len) })?;
        self.end += len;
        Ok(())
    }
}

impl Packet {
    fn with_block(size: usize, about: About) -> Result<Packet> {
        let block = heap::allocate(size)?.cast::<Header>();
        unsafe {
            block.write(Header { next: ptr::null_mut(), size, start: 0, end: 0, about });
            Ok(Packet(NonNull::new_unchecked(block)))
        }
    }

    /// An empty packet with room for `len` bytes.
    pub fn new(len: usize, about: About) -> Result<Packet> {
        Self::with_block((HEADER + len).next_power_of_two(), about)
    }

    /// A packet with all the data that is left in `from`.
    pub fn with(from: &mut dyn Input, about: About) -> Result<Packet> {
        let len = from.left();
        let mut packet = Self::new(len, about)?;
        packet.fill(from, len)?;
        Ok(packet)
    }

    /// The next packet of a stream, with up to `most` bytes. It takes fewer if they
    /// fill a block: half empty ones would waste memory.
    pub fn for_stream(from: &mut dyn Input, most: usize, about: About) -> Result<Packet> {
        let wanted = HEADER + most;
        let size = if wanted.is_power_of_two() { wanted } else { wanted.next_power_of_two() / 2 };
        let size = size.clamp(SMALL_BLOCK, LARGE_BLOCK);
        let mut packet = Self::with_block(size, about)?;
        packet.fill(from, most.min(size - HEADER))?;
        Ok(packet)
    }
}

impl core::ops::Deref for Packet {
    type Target = Header;

    fn deref(&self) -> &Header {
        unsafe { self.0.as_ref() }
    }
}

impl core::ops::DerefMut for Packet {
    fn deref_mut(&mut self) -> &mut Header {
        unsafe { self.0.as_mut() }
    }
}

impl Drop for Packet {
    fn drop(&mut self) {
        let block = self.0.as_ptr();
        unsafe {
            let size = (*block).size;
            block.drop_in_place();
            heap::release(block.cast(), size);
        }
    }
}

/// How much of a socket's buffer a datagram takes up, about as Linux counts it.
pub fn weight(len: usize) -> usize {
    (len + OVERHEAD).next_multiple_of(256)
}

/// Packets that wait for the receiver.
#[repr(C)]
pub struct Queue {
    first: *mut Header,
    last: *mut Header,
    packets: usize,
    bytes: usize,
    weight: usize,
    /// There was a message with files.
    had_files: bool,
}

impl Queue {
    pub const EMPTY: Self = Self {
        first: ptr::null_mut(),
        last: ptr::null_mut(),
        packets: 0,
        bytes: 0,
        weight: 0,
        had_files: false,
    };

    /// How much data there is.
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// How many packets there are. For a stream, this number means nothing.
    pub fn packets(&self) -> usize {
        self.packets
    }

    /// See the function with this name.
    pub fn weight(&self) -> usize {
        self.weight
    }

    pub fn push(&mut self, packet: Packet) {
        self.bytes += packet.len();
        self.packets += 1;
        self.weight += weight(packet.len());
        if packet.about.files.count() > 0 {
            self.had_files = true;
            packet.about.files.iter().for_each(garbage::note_sent);
        }
        let packet = core::mem::ManuallyDrop::new(packet).0.as_ptr();
        if self.last.is_null() {
            self.first = packet;
        } else {
            unsafe { (*self.last).next = packet };
        }
        self.last = packet;
    }

    pub fn pop(&mut self) -> Option<Packet> {
        let packet = Packet(NonNull::new(self.first)?);
        self.first = packet.next;
        if self.first.is_null() {
            self.last = ptr::null_mut();
        }
        self.bytes -= packet.len();
        self.packets -= 1;
        self.weight = self.weight.saturating_sub(weight(packet.len()));
        if packet.about.files.count() > 0 {
            garbage::note_taken();
        }
        Some(packet)
    }

    pub fn first(&self) -> Option<&Header> {
        unsafe { self.first.as_ref() }
    }

    pub fn take(&mut self) -> Queue {
        if self.had_files {
            garbage::note_taken();
        }
        core::mem::replace(self, Self::EMPTY)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Header> {
        let mut next = self.first;
        core::iter::from_fn(move || {
            let packet = unsafe { next.as_ref() }?;
            next = packet.next;
            Some(packet)
        })
    }

    // --- For streams ---

    /// Adds data at the end. This copies while the caller holds a lock, so it is
    /// for small amounts. If it fails, some of the data can already be there.
    pub fn append(&mut self, from: &mut dyn Input, len: usize) -> Result<()> {
        let mut left = len;
        while left > 0 {
            let room = unsafe { self.last.as_ref() }.map_or(0, |last| match last.about.is_nothing() {
                true => last.room(),
                false => 0,
            });
            if room == 0 {
                self.push(Packet::with_block(SMALL_BLOCK, About::NOTHING)?);
                continue;
            }
            let count = left.min(room);
            unsafe { &mut *self.last }.fill(from, count)?;
            self.bytes += count;
            left -= count;
        }
        Ok(())
    }

    /// The first packet of a stream that has data.
    pub fn first_with_data(&mut self) -> Option<&mut Header> {
        if self.bytes == 0 {
            return None;
        }
        // Only the last packet stays when it is empty, and there can be more behind
        // it by now.
        while unsafe { (*self.first).len() } == 0 {
            self.pop();
        }
        Some(unsafe { &mut *self.first })
    }

    /// Removes data from the first packet, after it was read. If the packet came
    /// with files, somebody has taken them out.
    pub fn consume(&mut self, len: usize) {
        let first = unsafe { &mut *self.first };
        first.start += len;
        self.bytes -= len;
        if first.len() > 0 {
            return;
        }
        if self.first == self.last && first.size == SMALL_BLOCK && first.about.is_nothing() {
            // The next small piece of data goes here.
            first.start = 0;
            first.end = 0;
        } else {
            self.pop();
        }
    }

    /// How much data there is before the urgent byte, if there is one.
    pub fn bytes_before_urgent(&self) -> Option<usize> {
        let at = self.iter().position(|packet| packet.about.is_urgent)?;
        Some(self.iter().take(at).map(|packet| packet.len()).sum())
    }

    /// Makes the urgent byte a part of the data.
    pub fn forget_urgent(&mut self) {
        let mut next = self.first;
        while let Some(packet) = unsafe { next.as_mut() } {
            packet.about.is_urgent = false;
            next = packet.next;
        }
    }

    /// Copies data without removing it. Calls `copy` for each piece until it
    /// returns false.
    pub fn each_piece(&self, mut copy: impl FnMut(&Header) -> Result<bool>) -> Result<()> {
        for packet in self.iter().filter(|packet| packet.len() > 0) {
            if !copy(packet)? {
                break;
            }
        }
        Ok(())
    }
}

/// The caller must not hold a lock, because packets can have files with them.
impl Drop for Queue {
    fn drop(&mut self) {
        while self.pop().is_some() {}
    }
}
