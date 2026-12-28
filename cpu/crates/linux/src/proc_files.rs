//! Files in `/proc` about the process's memory. The kernel does not know the mappings,
//! so the emulator writes these files itself, into a file without a name. When other
//! processes read them, they get the same contents from the kernel, which asks for them.

use crate::architecture::Linux;
use crate::far::address_of;
use crate::files::write_number;
use crate::kernel::{self, Result, number};
use crate::loader::AUXILIARY;
use crate::mappings::*;
use crate::memory::{self, Memory, USED};
use crate::threads::{self, Thread};
use crate::views;
use alloc::vec::Vec;
use core::fmt::Write;
use core::ops::Range;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Content {
    Maps,
    Smaps,
    SmapsSum,
    Auxiliary,
}

/// Is this a path to one of our files? Otherwise the kernel opens it.
fn find(path: &[u8]) -> Option<Content> {
    let mut parts =
        path.strip_prefix(b"/proc/")?.split(|&byte| byte == b'/').filter(|part| !part.is_empty());
    let mut own = [0; 10];
    let mut is_own = |part: &[u8], call: u32| {
        let id = kernel::call_with(call, &[]).unwrap_or(0) as u32;
        let digits = write_number(&mut own, id);
        part == &own[..digits]
    };
    let process = parts.next()?;
    if process != b"self" && process != b"thread-self" && !is_own(process, number::GETPID) {
        return None;
    }
    let mut name = parts.next()?;
    if name == b"task" {
        parts.next()?;
        name = parts.next()?;
    }
    if parts.next().is_some() {
        return None;
    }
    match name {
        b"maps" => Some(Content::Maps),
        b"smaps" => Some(Content::Smaps),
        b"smaps_rollup" => Some(Content::SmapsSum),
        b"auxv" => Some(Content::Auxiliary),
        _ => None,
    }
}

/// Opens the file if it is one of ours. `path` is an address in the program's memory.
pub fn open<A: Linux>(thread: &Thread<A>, path: u64, flags: u64) -> Option<Result<i64>> {
    const LONGEST: usize = 64;
    let control = thread.control();
    // Nearly all paths are something else, so look at the beginning first.
    if !memory::allows(path..path.checked_add(8)?, READ)
        || guest::memory::read::<u32>(control, path) != u32::from_le_bytes(*b"/pro")
    {
        return None;
    }
    // The path can end in the next page.
    let mut text = [0; LONGEST];
    let in_page = PAGE as u64 - path % PAGE as u64;
    let is_all_there = memory::allows(path..path.checked_add(LONGEST as u64)?, READ);
    let end = if is_all_there { LONGEST } else { in_page.min(LONGEST as u64) as usize };
    guest::memory::read_bytes(control, path, &mut text[..end]);
    let length = text.iter().position(|&byte| byte == 0)?;
    let content = find(&text[..length])?;
    Some(create(content, flags))
}

/// What other processes read. The kernel knows the files by these numbers.
pub fn contents(number: u32) -> Option<Vec<u8>> {
    let content = match number {
        0 => Content::Maps,
        1 => Content::Smaps,
        2 => Content::Auxiliary,
        _ => return None,
    };
    Some(write(content))
}

fn write(content: Content) -> Vec<u8> {
    match content {
        Content::Maps => maps(false),
        Content::Smaps => maps(true),
        Content::SmapsSum => sum(),
        Content::Auxiliary => {
            let saved = AUXILIARY.lock();
            saved.0[..saved.1].iter().flat_map(|word| word.to_le_bytes()).collect()
        }
    }
}

fn create(content: Content, flags: u64) -> Result<i64> {
    let bytes = write(content);
    const O_CLOEXEC: u64 = 0o2000000;
    let name = b"maps\0".as_ptr() as usize as u64;
    let closes = (flags & O_CLOEXEC != 0) as u64;
    let fd = kernel::call_with(number::MEMFD_CREATE, &[name, closes])?;
    let mut done = 0;
    while done < bytes.len() {
        let rest = &bytes[done..];
        let arguments = [fd as u64, rest.as_ptr() as usize as u64, rest.len() as u64, done as u64];
        done += kernel::call_with(number::PWRITE64, &arguments)? as usize;
    }
    Ok(fd)
}

/// Text for a file. Writing never fails.
#[derive(Default)]
struct Text(Vec<u8>);

impl Write for Text {
    fn write_str(&mut self, text: &str) -> core::fmt::Result {
        self.0.extend_from_slice(text.as_bytes());
        Ok(())
    }
}

/// One mapping, copied, because the heap may need the lock that protects them.
struct Line {
    mapping: Mapping,
    /// See `views.rs`.
    name: u32,
    /// The first address, if it is a far one. See `far.rs`.
    far: Option<u64>,
    device: u64,
    node: u64,
    path: Vec<u8>,
    used: u32,
}

impl Line {
    /// The first address, as the program knows it, and the one behind the last.
    fn addresses(&self) -> Range<u64> {
        let Mapping { start, end, .. } = self.mapping;
        if let Some(first) = self.far {
            return first..first + (end - start) as u64;
        }
        views::address(self.name, start)..views::address(self.name, end)
    }
}

fn lines() -> Vec<Line> {
    let count = {
        let memory = memory::lock();
        memory.table.all().len() + memory.views.all().len()
    };
    let mut lines: Vec<Line> = Vec::with_capacity(count + 16);
    add_lines(&mut lines);
    // They are in the order of their places, and the program expects that of their addresses.
    lines.sort_by_key(|line| line.addresses().start);
    add_views(&mut lines);
    lines
}

/// Shared memory that is mapped more than once. These addresses are above all others.
fn add_views(lines: &mut Vec<Line>) {
    for index in 0.. {
        let mut name = Vec::with_capacity(LONGEST_NAME);
        let memory = memory::lock();
        let Some(&view) = memory.views.all().get(index) else { return };
        let (device, node) = describe_source(&memory, &view.mapping, &mut name);
        drop(memory);
        if lines.len() < lines.capacity() {
            lines.push(Line {
                mapping: view.mapping,
                name: view.name,
                far: None,
                device,
                node,
                path: name,
                used: 0,
            });
        }
    }
}

/// Room for a name, so that nobody needs the heap while the lock is taken.
const LONGEST_NAME: usize = 256;

/// Finds the device and the node of a mapping's file, and writes its name, or what Linux shows
/// instead.
fn describe_source(memory: &Memory, mapping: &Mapping, name: &mut Vec<u8>) -> (u64, u64) {
    if let Some(file) = memory.files.get(mapping.file) {
        name.extend_from_slice(file.path());
        return (file.id.device, file.id.node);
    }
    name.extend_from_slice(match mapping.kind {
        Kind::Heap => b"[heap]",
        Kind::Stack => b"[stack]",
        Kind::Vdso => b"[vdso]",
        Kind::Shared => b"/dev/zero (deleted)",
        _ => b"",
    });
    (0, 0)
}

fn add_lines(lines: &mut Vec<Line>) {
    let mut index = 0;
    loop {
        let mut name = Vec::with_capacity(LONGEST_NAME);
        let memory = memory::lock();
        let Some(&(mut mapping)) = memory.table.all().get(index) else { return };
        index += 1;
        if mapping.kind == Kind::Own {
            continue;
        }
        // For the program, the pages behind the end of the file belong to the mapping.
        if let Some(rest) = memory.table.all().get(index).filter(|rest| rest.is_rest_of(&mapping)) {
            mapping.end = rest.end;
            index += 1;
        }
        let (device, node) = describe_source(&memory, &mapping, &mut name);
        if mapping.kind == Kind::Stack && mapping.end == memory::stack().end {
            // On Linux, it begins with 132 KB and grows from there.
            let start = memory::used_stack().start.min(mapping.end - (132 << 10));
            mapping.start = mapping.start.max(start);
        }
        let mut used = 0;
        if mapping.kind != Kind::Shared {
            USED.each_run(mapping.start..mapping.end, |run| used += run.end - run.start);
        }
        let is_far = mapping.kind == Kind::Far;
        let far = is_far.then(|| address_of(mapping.start, mapping.uses));
        drop(memory);
        if lines.len() < lines.capacity() {
            lines.push(Line { mapping, name: views::FIRST, far, device, node, path: name, used });
        }
    }
}

fn maps(with_details: bool) -> Vec<u8> {
    let mut text = Text::default();
    for line in lines() {
        let Mapping { offset, protection, kind, .. } = line.mapping;
        let Range { start, end } = line.addresses();
        let from = text.0.len();
        let flag = |bit: u8, name: char| if protection & bit != 0 { name } else { '-' };
        let is_shared = kind == Kind::Shared || line.mapping.flags & SHARED_COPY != 0;
        let sharing = if is_shared { 's' } else { 'p' };
        // As in Linux's `MAJOR` and `MINOR`, after `stat` has put them together.
        let major = line.device >> 8 & 0xFFF | line.device >> 32 & !0xFFF;
        let minor = line.device & 0xFF | line.device >> 12 & !0xFF & 0xFFFF_FFFF;
        let _ = write!(
            text,
            "{start:08x}-{end:08x} {}{}{}{sharing} {offset:08x} {major:02x}:{minor:02x} {}",
            flag(READ, 'r'),
            flag(WRITE, 'w'),
            flag(EXECUTE, 'x'),
            line.node,
        );
        text.0.push(b' ');
        if !line.path.is_empty() {
            const NAMES_AT: usize = 73;
            let width = (from + NAMES_AT).max(text.0.len());
            text.0.resize(width, b' ');
            text.0.extend_from_slice(&line.path);
        }
        text.0.push(b'\n');
        if with_details {
            describe(&mut text, line.mapping.length(), line.used, &line.mapping);
        }
    }
    text.0
}

fn sum() -> Vec<u8> {
    let lines = lines();
    let mut text = Text::default();
    let start = lines.first().map_or(0, |line| line.addresses().start);
    let end = lines.last().map_or(0, |line| line.addresses().end);
    let _ = writeln!(
        text,
        "{start:08x}-{end:08x} ---p 00000000 00:00 0                                  [rollup]"
    );
    let used = lines.iter().map(|line| line.used / 1024).sum::<u32>();
    amounts(&mut text, used);
    text.0
}

fn describe(text: &mut Text, size: u32, used: u32, mapping: &Mapping) {
    let _ = writeln!(text, "Size:           {:8} kB", size / 1024);
    let _ = writeln!(text, "KernelPageSize: {:8} kB\nMMUPageSize:    {:8} kB", 4, 4);
    amounts(text, used / 1024);
    let _ = writeln!(text, "THPeligible:    {:8}", 0);
    let _ = write!(text, "VmFlags:");
    for (bit, name) in [(READ, " rd"), (WRITE, " wr"), (EXECUTE, " ex")] {
        if mapping.protection & bit != 0 {
            let _ = write!(text, "{name}");
        }
    }
    let _ = writeln!(text, " mr mw me ac");
}

/// Everything that is used belongs to this process alone. Only after a `fork`, it says that
/// everything belongs to the parent too, as on Linux before one of them writes. Redis looks
/// for this, and does not start without it.
fn amounts(text: &mut Text, used: u32) {
    let (own, shared) = if threads::is_copy() { (0, used) } else { (used, 0) };
    let part = own + shared / 2;
    let rows = [
        ("Rss", used),
        ("Pss", part),
        ("Pss_Dirty", part),
        ("Shared_Clean", 0),
        ("Shared_Dirty", shared),
        ("Private_Clean", 0),
        ("Private_Dirty", own),
        ("Referenced", used),
        ("Anonymous", used),
        ("KSM", 0),
        ("LazyFree", 0),
        ("AnonHugePages", 0),
        ("ShmemPmdMapped", 0),
        ("FilePmdMapped", 0),
        ("Shared_Hugetlb", 0),
        ("Private_Hugetlb", 0),
        ("Swap", 0),
        ("SwapPss", 0),
        ("Locked", 0),
    ];
    for (name, value) in rows {
        let spaces = 15usize.saturating_sub(name.len());
        let _ = writeln!(text, "{name}:{:spaces$}{value:8} kB", "");
    }
}
