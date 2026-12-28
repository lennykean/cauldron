//! Loads a program file and its interpreter, and prepares the stack.

use crate::architecture::Linux;
use crate::files;
use crate::kernel::errno::*;
use crate::kernel::{self, Error, Result, number};
use crate::layout::*;
use crate::lock::Lock;
use crate::mappings::*;
use crate::memory::{self, Memory, Request, USED, page_up};
use alloc::vec::Vec;
use core::ops::Range;
use guest::Control;

const HEADER_SIZE: usize = 64;
const SEGMENT_SIZE: usize = 56;
/// Linux's limit for all segment headers together.
const LARGEST_TABLE: usize = 65536;

const TYPE_FIXED: u16 = 2;
const TYPE_MOVABLE: u16 = 3;

const SEGMENT_LOAD: u32 = 1;
const SEGMENT_INTERPRETER: u32 = 3;
const SEGMENT_HEADERS: u32 = 6;
const SEGMENT_STACK: u32 = 0x6474_e551;

const MAP_PRIVATE_FIXED: u32 = 0x12;

/// A program or library, before it is loaded.
pub struct ProgramFile {
    fd: i32,
    pub machine: u16,
    is_movable: bool,
    entry: u64,
    segments_at: u64,
    segments: Vec<Segment>,
}

#[derive(Clone, Copy)]
struct Segment {
    kind: u32,
    flags: u32,
    offset: u64,
    address: u64,
    file_size: u64,
    size: u64,
    align: u64,
}

fn number_at<const N: usize>(bytes: &[u8], at: usize) -> [u8; N] {
    bytes[at..at + N].try_into().unwrap()
}

impl Segment {
    fn parse(bytes: &[u8]) -> Self {
        let long = |at| u64::from_le_bytes(number_at(bytes, at));
        let int = |at| u32::from_le_bytes(number_at(bytes, at));
        Segment {
            kind: int(0),
            flags: int(4),
            offset: long(8),
            address: long(16),
            file_size: long(32),
            size: long(40),
            align: long(48),
        }
    }

    fn protection(&self) -> u8 {
        let has = |flag, protection| if self.flags & flag != 0 { protection } else { 0 };
        has(4, READ) | has(2, WRITE) | has(1, EXECUTE)
    }
}

fn read_exactly(fd: i32, offset: u64, to: &mut [u8]) -> Result<()> {
    let mut done = 0;
    while done < to.len() {
        let rest = &mut to[done..];
        let address = rest.as_mut_ptr() as usize as u64;
        let arguments = [fd as u64, address, rest.len() as u64, offset + done as u64];
        match kernel::call_with(number::PREAD64, &arguments)? {
            0 => return Err(Error(ENOEXEC)),
            count => done += count as usize,
        }
    }
    Ok(())
}

impl ProgramFile {
    /// Reads the headers. Closes the file when it is dropped.
    pub fn open(fd: i32) -> Result<Self> {
        let mut file = ProgramFile {
            fd,
            machine: 0,
            is_movable: false,
            entry: 0,
            segments_at: 0,
            segments: Vec::new(),
        };
        let mut header = [0; HEADER_SIZE];
        read_exactly(fd, 0, &mut header)?;
        let short = |at| u16::from_le_bytes(number_at(&header, at));
        let long = |at| u64::from_le_bytes(number_at(&header, at));
        // 64 bits, little-endian.
        if header[..6] != *b"\x7fELF\x02\x01" || !matches!(short(16), TYPE_FIXED | TYPE_MOVABLE) {
            return Err(Error(ENOEXEC));
        }
        let count = short(56) as usize;
        if short(54) as usize != SEGMENT_SIZE || count == 0 || count * SEGMENT_SIZE > LARGEST_TABLE
        {
            return Err(Error(ENOEXEC));
        }
        file.machine = short(18);
        file.is_movable = short(16) == TYPE_MOVABLE;
        file.entry = long(24);
        file.segments_at = long(32);
        let mut table = alloc::vec![0; count * SEGMENT_SIZE];
        read_exactly(fd, file.segments_at, &mut table)?;
        file.segments.extend(table.chunks_exact(SEGMENT_SIZE).map(Segment::parse));
        Ok(file)
    }

    fn loads(&self) -> impl Iterator<Item = &Segment> {
        self.segments.iter().filter(|segment| segment.kind == SEGMENT_LOAD && segment.size != 0)
    }

    /// The pages that all segments need together.
    fn extent(&self) -> Result<Range<u32>> {
        let start = self.loads().map(|segment| segment.address).min().ok_or(Error(ENOEXEC))?;
        let end = self.loads().map(|segment| segment.address.saturating_add(segment.size)).max();
        let end = end.and_then(page_up).filter(|&end| end <= END).ok_or(Error(ENOMEM))?;
        Ok(start as u32 & !(PAGE - 1)..end)
    }

    fn interpreter(&self) -> Result<Option<Vec<u8>>> {
        let Some(segment) =
            self.segments.iter().find(|segment| segment.kind == SEGMENT_INTERPRETER)
        else {
            return Ok(None);
        };
        if !(2..=4096).contains(&segment.file_size) {
            return Err(Error(ENOEXEC));
        }
        let mut path = alloc::vec![0; segment.file_size as usize];
        read_exactly(self.fd, segment.offset, &mut path)?;
        if path.last() != Some(&0) { Err(Error(ENOEXEC)) } else { Ok(Some(path)) }
    }

    /// Where to load it. A file that can be moved has addresses that begin near 0.
    fn find_base(&self, memory: &mut Memory, role: Role) -> Result<u32> {
        if !self.is_movable {
            return Ok(0);
        }
        let extent = self.extent()?;
        let length = extent.end - extent.start;
        let align =
            self.loads().map(|segment| segment.align).filter(|align| align.is_power_of_two());
        let align = align.max().unwrap_or(0).clamp(PAGE as u64, 0x20_0000) as u32;
        let place = match role {
            Role::Program => memory.table.find_room(PROGRAM..libraries().end, length, align),
            Role::Interpreter => {
                let seed = files::hash(&kernel::file_id(self.fd)?.unwrap_or_default().contents);
                memory.find_library_place(seed, length).filter(|place| place % align == 0)
            }
        };
        let place = place.or_else(|| memory.find_room(length, align)).ok_or(Error(ENOMEM))?;
        Ok(place - extent.start)
    }

    /// Maps all segments. Returns the end of the last one.
    fn map(&self, memory: &mut Memory, base: u32) -> Result<u32> {
        let mut last = 0;
        for segment in self.loads() {
            let address = base as u64 + segment.address;
            let start = address & !(PAGE as u64 - 1);
            let before = address - start;
            if segment.offset % PAGE as u64 != before || segment.file_size > segment.size {
                return Err(Error(ENOEXEC));
            }
            let file_end = address + segment.file_size;
            let end = address + segment.size;
            let pages_end = |end| page_up(end).ok_or(Error(ENOMEM));
            let mut request = Request {
                address: start,
                length: pages_end(file_end)? as u64 - start,
                protection: segment.protection() as u32,
                flags: MAP_PRIVATE_FIXED,
                fd: self.fd,
                offset: segment.offset - before,
            };
            if segment.file_size > 0 {
                memory.map(&request)?;
            } else {
                request.length = 0;
            }
            if end > file_end {
                // Variables that begin as zeros: the rest of the last page, and more pages.
                // Linux clears that page to its end, also behind the last variable. ld.so uses
                // what is left of it as its first memory, and relies on the zeros.
                let rest = pages_end(file_end)?;
                if segment.file_size > 0 && segment.protection() & WRITE != 0 {
                    memory::clear_part(file_end as u32..rest);
                }
                let from = if segment.file_size > 0 { rest as u64 } else { start };
                let more = pages_end(end)? as u64;
                if more > from {
                    let flags = MAP_PRIVATE_FIXED | 0x20;
                    memory.map(&Request {
                        address: from,
                        length: more - from,
                        flags,
                        fd: -1,
                        offset: 0,
                        ..request
                    })?;
                }
            }
            last = last.max(pages_end(end)?);
        }
        Ok(last)
    }

    /// The address of the segment table in memory. The interpreter needs it.
    fn table_address(&self, base: u32) -> u64 {
        if let Some(own) = self.segments.iter().find(|segment| segment.kind == SEGMENT_HEADERS) {
            return base as u64 + own.address;
        }
        let holds_table = |segment: &&Segment| {
            (segment.offset..segment.offset + segment.file_size).contains(&self.segments_at)
        };
        let holder = self.loads().find(holds_table);
        holder
            .map_or(0, |segment| base as u64 + segment.address + self.segments_at - segment.offset)
    }
}

impl Drop for ProgramFile {
    fn drop(&mut self) {
        let _ = kernel::call_with(number::CLOSE, &[self.fd as u64]);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Program,
    Interpreter,
}

/// Loads the program. Returns the state of its first thread.
pub fn load<A: Linux>(program: ProgramFile) -> Result<A::Cpu> {
    let mut memory = memory::lock();
    let memory = &mut *memory;
    let base = program.find_base(memory, Role::Program)?;
    let end = program.map(memory, base)?;
    let program_entry = base as u64 + program.entry;

    let mut entry = program_entry;
    let mut interpreter_base = 0;
    if let Some(path) = program.interpreter()? {
        let interpreter = ProgramFile::open(open(&path)?)?;
        if interpreter.machine != A::MACHINE {
            return Err(Error(ENOEXEC));
        }
        let base = interpreter.find_base(memory, Role::Interpreter)?;
        interpreter.map(memory, base)?;
        entry = base as u64 + interpreter.entry;
        interpreter_base = base as u64;
    }

    let limit = if end <= emulator().start { emulator().start } else { END };
    memory.set_heap(end, limit);
    map_signal_return::<A>(memory)?;

    let stack_is_code = (program.segments.iter())
        .any(|segment| segment.kind == SEGMENT_STACK && segment.protection() & EXECUTE != 0);
    let protection = READ | WRITE | if stack_is_code { EXECUTE } else { 0 };
    // An argument needs one byte or more in the text, and eight for its address.
    let arguments = 9 * kernel::exec_info(&mut []) as u32;
    let range = memory.place_stack(arguments)?;
    let stack = Mapping::new(range.clone(), protection, Kind::Stack);
    let stack = Mapping { flags: WAS_WRITABLE, ..stack };
    memory.table.insert(stack).map_err(|_| Error(ENOMEM))?;
    USED.mark(range);

    let facts = Facts {
        table: program.table_address(base),
        table_count: program.segments.len() as u64,
        interpreter_base,
        entry: program_entry,
    };
    let stack = write_stack::<A>(&facts);
    Ok(A::new_cpu(entry, stack))
}

/// Opens a file. The path ends with a zero.
fn open(path: &[u8]) -> Result<i32> {
    const HERE: u64 = -100i64 as u64;
    const O_CLOEXEC: u64 = 0o2000000;
    let path = path.as_ptr() as usize as u64;
    kernel::call_with(number::OPENAT, &[HERE, path, O_CLOEXEC, 0]).map(|fd| fd as i32)
}

fn map_signal_return<A: Linux>(memory: &mut Memory) -> Result<()> {
    let range = vdso()..vdso() + PAGE;
    let mapping = Mapping::new(range.clone(), READ | EXECUTE, Kind::Vdso);
    memory.table.insert(mapping).map_err(|_| Error(ENOMEM))?;
    guest::memory::write_bytes(&Control::default(), range.start as u64, A::RETURN_FROM_SIGNAL);
    USED.mark(range);
    Ok(())
}

/// What the interpreter wants to know about the program.
struct Facts {
    table: u64,
    table_count: u64,
    interpreter_base: u64,
    entry: u64,
}

const MOST_FACTS: usize = 24;

/// The auxiliary vector as the program got it, for `/proc/self/auxv`.
pub static AUXILIARY: Lock<([u64; MOST_FACTS * 2], usize)> = Lock::new(([0; MOST_FACTS * 2], 0));

/// Writes the arguments, the environment and the auxiliary vector as Linux does. Returns
/// the stack pointer.
fn write_stack<A: Linux>(facts: &Facts) -> u64 {
    let mut stack = Stack { control: Control::default(), at: memory::stack().end as u64 };
    stack.push(&[0; 8]);
    // Two numbers, and then all strings. They stay together in this order, because programs
    // such as nginx write their title over all of them. The kernel remembers where it has
    // written them, and shows the title to `ps`.
    let info = stack.reserve(kernel::exec_info(&mut []));
    kernel::exec_info(info);
    let count = |at| u32::from_le_bytes(number_at(info, at)) as usize;
    let (args_count, env_count) = (count(0), count(4));
    let (strings, texts) = (stack.at + 8, &info[8..]);
    let mut addresses = Vec::new();
    let mut at = 0;
    for _ in 0..args_count + env_count {
        addresses.push(strings + at as u64);
        at +=
            texts[at..].iter().position(|&byte| byte == 0).map_or(texts.len() - at, |end| end + 1);
    }
    let file_name = strings + at as u64;

    stack.at &= !15;
    let platform = stack.push(b"\0").min(stack.push(A::PLATFORM.as_bytes()));
    let mut random = [0u8; 16];
    let to = random.as_mut_ptr() as usize as u64;
    let _ = kernel::call_with(number::GETRANDOM, &[to, random.len() as u64, 0]);
    let random = stack.push(&random);

    let id = |number| kernel::call_with(number, &[]).unwrap_or(0) as u64;
    let vector: [(u64, u64); 19] = [
        (51, A::SIGNAL_FRAME_SIZE),  // AT_MINSIGSTKSZ
        (16, A::FEATURES[0]),        // AT_HWCAP
        (6, PAGE as u64),            // AT_PAGESZ
        (17, 100),                   // AT_CLKTCK
        (3, facts.table),            // AT_PHDR
        (4, SEGMENT_SIZE as u64),    // AT_PHENT
        (5, facts.table_count),      // AT_PHNUM
        (7, facts.interpreter_base), // AT_BASE
        (8, 0),                      // AT_FLAGS
        (9, facts.entry),            // AT_ENTRY
        (11, id(number::GETUID)),
        (12, id(number::GETEUID)),
        (13, id(number::GETGID)),
        (14, id(number::GETEGID)),
        (23, kernel::is_secure() as u64), // AT_SECURE
        (25, random),                     // AT_RANDOM
        (26, A::FEATURES[1]),             // AT_HWCAP2
        (31, file_name),                  // AT_EXECFN
        (15, platform),                   // AT_PLATFORM
    ];
    let mut words = Vec::new();
    words.push(args_count as u64);
    words.extend_from_slice(&addresses[..args_count]);
    words.push(0);
    words.extend_from_slice(&addresses[args_count..]);
    words.push(0);
    let auxiliary_from = words.len();
    words.extend(vector.iter().flat_map(|&(kind, value)| [kind, value]));
    words.extend([0, 0]);
    {
        let mut saved = AUXILIARY.lock();
        let auxiliary = &words[auxiliary_from..];
        saved.0[..auxiliary.len()].copy_from_slice(auxiliary);
        saved.1 = auxiliary.len();
    }

    stack.at = stack.at - 8 * words.len() as u64 & !15;
    let start = stack.at;
    for (index, &word) in words.iter().enumerate() {
        guest::memory::write(&stack.control, start + 8 * index as u64, word);
    }
    start
}

struct Stack {
    control: Control,
    at: u64,
}

impl Stack {
    /// Room for something that the kernel writes.
    fn reserve(&mut self, size: usize) -> &'static mut [u8] {
        self.at -= size as u64;
        // Nothing else has this part of the stack.
        unsafe { core::slice::from_raw_parts_mut(self.at as usize as *mut u8, size) }
    }

    fn push(&mut self, bytes: &[u8]) -> u64 {
        self.at -= bytes.len() as u64;
        guest::memory::write_bytes(&self.control, self.at, bytes);
        self.at
    }
}
