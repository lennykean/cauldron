//! What happens to bytes on their way through a terminal.
//!
//! What the user types goes through [`Discipline::receive`]. That edits the line,
//! shows it on the screen, and turns Ctrl-C into a signal. What programs write
//! goes through [`Discipline::write`], which turns `\n` into `\r\n`.
//!
//! Linux calls this N_TTY. This does the same, also where Linux is odd, because
//! shells and editors depend on the details. It knows nothing about processes,
//! locks or open files. That is all in terminal.rs.

use crate::abi::*;
use crate::program::Output;
use crate::{Result, heap};
use core::mem::replace;
use core::slice::{self, from_raw_parts};

/// How much input and output fits. Linux has room for about the same.
const INPUT: usize = 65536;
const OUTPUT: usize = 65536;

/// The longest line, with its end. What comes after that replaces the last byte.
const MAX_LINE: u64 = 4096;

/// How much of what programs wrote stays after Ctrl-C. Linux drops all output that
/// the other end of the terminal has not taken yet, except for these first bytes.
const KEPT_OUTPUT: usize = 4095;

/// How much fits into the list of echoes, and how much of it waits at most while the
/// output is stopped. The oldest ones are forgotten.
const ECHOES: usize = 4096;
const MAX_ECHOES: usize = ECHOES - 288;

/// Echoes are shown when there are this many, or at the end of the input.
const MANY_ECHOES: usize = 256;

// The list of echoes has bytes and these operations. An operation is OPERATION and one
// of the numbers here, or a control character to show as ^X, or OPERATION again for
// the byte itself.
const OPERATION: u8 = 0xff;
const MOVE_BACK: u8 = 0x80;
const NOTE_LINE_START: u8 = 0x81;
/// Followed by the columns that were used since the last tab, or since the line began.
const ERASE_TAB: u8 = 0x82;
const AFTER_TAB: u8 = 0x80;

/// The most bytes that one byte can become: a tab, as spaces.
const LONGEST: usize = 8;

// Settings that Linux has and POSIX does not. The others are in abi.rs.
const PARMRK: u32 = 0o10;
const IUCLC: u32 = 0o1000;
const IXANY: u32 = 0o4000;
const OLCUC: u32 = 0o2;
const OCRNL: u32 = 0o10;
const ONOCR: u32 = 0o20;
const ONLRET: u32 = 0o40;
const XTABS: u32 = 0o14000;
const CSIZE: u32 = 0o60;
const PARENB: u32 = 0o400;
const ECHOPRT: u32 = 0o2000;
const EXTPROC: u32 = 0o200000;
const VREPRINT: i32 = 12;

// What happened, for a master in packet mode (TIOCPKT). Such a program does a part
// of the work itself, on another PC, and has to know about these.
const INPUT_DROPPED: u8 = 1;
const OUTPUT_DROPPED: u8 = 2;
const STOPPED: u8 = 4;
const STARTED: u8 = 8;
const FLOW_CONTROL_OFF: u8 = 16;
const FLOW_CONTROL_ON: u8 = 32;
const SETTINGS_CHANGED: u8 = 64;

/// The settings of a new terminal on Linux.
pub const SETTINGS: Termios = Termios {
    iflag: ICRNL | IXON,
    oflag: OPOST | ONLCR,
    cflag: B38400 | CS8 | CREAD,
    lflag: ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | ECHOKE | IEXTEN,
    line: 0,
    // In the order of VINTR, VQUIT and so on. 0 means none.
    cc: [3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0, 0, 0],
};

/// A ring of bytes in a block of the heap.
#[repr(C)]
struct Ring<const SIZE: usize> {
    bytes: *mut u8,
    /// How many bytes ever went out, and how many came in. Where a byte is in the
    /// block follows from its number.
    start: u64,
    end: u64,
}

impl<const SIZE: usize> Ring<SIZE> {
    fn create() -> Result<Self> {
        Ok(Self { bytes: heap::allocate(SIZE)?, start: 0, end: 0 })
    }

    fn release(&self) {
        heap::release(self.bytes, SIZE);
    }

    fn len(&self) -> usize {
        (self.end - self.start) as usize
    }

    fn room(&self) -> usize {
        SIZE - self.len()
    }

    fn get(&self, number: u64) -> u8 {
        unsafe { *self.bytes.add(number as usize % SIZE) }
    }

    /// Adds as many bytes as fit, and returns how many.
    fn push(&mut self, bytes: &[u8]) -> usize {
        let count = bytes.len().min(self.room());
        let at = self.end as usize % SIZE;
        let first = count.min(SIZE - at);
        unsafe {
            self.bytes.add(at).copy_from_nonoverlapping(bytes.as_ptr(), first);
            self.bytes.copy_from_nonoverlapping(bytes.as_ptr().add(first), count - first);
        }
        self.end += count as u64;
        count
    }

    /// The one or two pieces that hold these bytes.
    fn pieces(&self, from: u64, to: u64) -> [&[u8]; 2] {
        let count = (to - from) as usize;
        let at = from as usize % SIZE;
        let first = count.min(SIZE - at);
        unsafe { [from_raw_parts(self.bytes.add(at), first), from_raw_parts(self.bytes, count - first)] }
    }

    /// Moves out the oldest bytes, up to the one with number `end` or as many as
    /// there is room for.
    fn pop(&mut self, end: u64, to: &mut Output) -> Result<()> {
        let end = end.min(self.start + to.room() as u64);
        for piece in self.pieces(self.start, end) {
            to.write(piece)?;
        }
        self.start = end;
        Ok(())
    }
}

/// One bit for each byte of the input: does a line end there?
type Marks = [u64; INPUT / 64];

#[repr(C)]
pub struct Discipline {
    settings: Termios,

    /// What was typed and not read yet. Without ICANON, all of it can be read.
    input: Ring<INPUT>,
    /// With ICANON, only what comes before this. The rest is the line that the
    /// user is still typing.
    complete: u64,
    marks: *mut Marks,
    /// The next byte is not special. Ctrl-V does this.
    is_literal: bool,
    /// With ECHOPRT: erased characters are being shown between \ and /.
    is_erasing: bool,

    /// What the other end of the terminal has not taken yet.
    output: Ring<OUTPUT>,
    /// Between Ctrl-S and Ctrl-Q, no more output is accepted.
    is_stopped: bool,
    /// A program did the same with TCXONC. Then Ctrl-Q does not help.
    is_held: bool,
    /// What to show of the input. How that looks depends on the settings and on the
    /// column at the moment when it is shown, which can be much later.
    echoes: Ring<ECHOES>,
    /// The end of the list when somebody last tried to show it.
    tried_echoes: u64,
    /// Where the cursor is, and where it was when the user began the line. Only
    /// needed to know how wide a tab is.
    column: u32,
    line_column: u32,

    events: u8,
}

/// When a `read` is done.
pub struct Wanted {
    pub is_met: bool,
    /// Without ICANON: how much could be read now, how many bytes there should be,
    /// and how long to wait for more, in tenths of a second. 0 means forever.
    pub count: usize,
    pub least: usize,
    pub time: u8,
}

/// What `receive` did.
pub struct Received {
    /// How many bytes it has dealt with.
    pub count: usize,
    /// The signal that the last of them stands for, or 0. The caller sends it, and
    /// then goes on with the rest.
    pub signal: i32,
}

impl Discipline {
    pub fn create() -> Result<Self> {
        let marks = heap::allocate_zeroed(size_of::<Marks>())?;
        let input = Ring::create().inspect_err(|_| heap::release(marks, size_of::<Marks>()))?;
        let output = Ring::create().inspect_err(|_| {
            input.release();
            heap::release(marks, size_of::<Marks>());
        })?;
        let echoes = Ring::create().inspect_err(|_| {
            output.release();
            input.release();
            heap::release(marks, size_of::<Marks>());
        })?;
        Ok(Self {
            settings: SETTINGS,
            input,
            complete: 0,
            marks: marks.cast(),
            is_literal: false,
            is_erasing: false,
            output,
            is_stopped: false,
            is_held: false,
            echoes,
            tried_echoes: 0,
            column: 0,
            line_column: 0,
            events: 0,
        })
    }

    /// Gives back its memory. The value must not be used after this.
    pub fn release(&self) {
        self.input.release();
        self.output.release();
        self.echoes.release();
        heap::release(self.marks.cast(), size_of::<Marks>());
    }

    fn input_flag(&self, flag: u32) -> bool {
        self.settings.iflag & flag != 0
    }

    fn output_flag(&self, flag: u32) -> bool {
        self.settings.oflag & flag != 0
    }

    fn flag(&self, flag: u32) -> bool {
        self.settings.lflag & flag != 0
    }

    /// Is this the special character with that index?
    fn is(&self, byte: u8, index: i32) -> bool {
        byte != 0 && self.settings.cc[index as usize] == byte
    }

    /// Does input arrive line by line?
    pub fn is_by_line(&self) -> bool {
        // EXTPROC means that somebody else, for example telnet, edits the line.
        self.settings.lflag & (ICANON | EXTPROC) == ICANON
    }

    // --- Settings

    pub fn settings(&self) -> Termios {
        self.settings
    }

    pub fn change_settings(&mut self, mut new: Termios) {
        // This is all that such a terminal can do on Linux too.
        new.cflag = new.cflag & !(CSIZE | PARENB) | CS8 | CREAD;
        let old = replace(&mut self.settings, new);
        if (old.lflag ^ new.lflag) & (ICANON | EXTPROC) != 0 {
            self.clear_marks();
            self.complete = self.input.start;
            if self.flag(ICANON) && self.input.len() > 0 {
                // What was typed before counts as a line.
                self.mark(self.input.end - 1);
                self.complete = self.input.end;
            }
            self.is_literal = false;
            self.is_erasing = false;
        }
        if old.iflag & IXON != 0 && !self.input_flag(IXON) {
            self.start();
            self.show_echoes();
        }
        let has_flow_control = has_usual_flow_control(&new);
        if has_flow_control != has_usual_flow_control(&old) {
            self.events &= !(FLOW_CONTROL_ON | FLOW_CONTROL_OFF);
            self.events |= if has_flow_control { FLOW_CONTROL_ON } else { FLOW_CONTROL_OFF };
        }
        if (old.lflag | new.lflag) & EXTPROC != 0 {
            self.events |= SETTINGS_CHANGED;
        }
    }

    /// What happened since the last time.
    pub fn take_events(&mut self) -> u8 {
        core::mem::take(&mut self.events)
    }

    pub fn has_events(&self) -> bool {
        self.events != 0
    }

    // --- Lines

    fn mark(&mut self, number: u64) {
        let at = number as usize % INPUT;
        unsafe { (*self.marks)[at / 64] |= 1 << (at % 64) };
    }

    fn unmark(&mut self, number: u64) {
        let at = number as usize % INPUT;
        unsafe { (*self.marks)[at / 64] &= !(1 << (at % 64)) };
    }

    fn is_marked(&self, number: u64) -> bool {
        let at = number as usize % INPUT;
        unsafe { (*self.marks)[at / 64] & (1 << (at % 64)) != 0 }
    }

    fn clear_marks(&mut self) {
        unsafe { (*self.marks).fill(0) };
    }

    fn append(&mut self, byte: u8) {
        self.input.push(&[byte]);
    }

    /// With PARMRK, a program can tell this byte from the start of a mark.
    fn append_marked(&mut self, byte: u8) {
        if byte == 0xff && self.input_flag(PARMRK) {
            self.append(byte);
        }
        self.append(byte);
    }

    fn end_line(&mut self, byte: u8) {
        self.mark(self.input.end);
        self.append(byte);
        self.complete = self.input.end;
    }

    pub fn drop_input(&mut self) {
        self.clear_marks();
        self.input.start = self.input.end;
        self.complete = self.input.end;
        // `is_literal` stays, as on Linux.
        self.is_erasing = false;
        self.events |= INPUT_DROPPED;
    }

    // --- Output

    /// Moves the cursor as `byte` does, and returns what to write for it.
    fn translate(&mut self, byte: u8) -> ([u8; LONGEST], usize) {
        let mut shown = [byte; LONGEST];
        match byte {
            b'\n' => {
                if self.output_flag(ONLRET) {
                    self.column = 0;
                }
                if self.output_flag(ONLCR) {
                    self.column = 0;
                    self.line_column = 0;
                    shown[0] = b'\r';
                    shown[1] = b'\n';
                    return (shown, 2);
                }
                self.line_column = self.column;
            }
            b'\r' => {
                if self.output_flag(ONOCR) && self.column == 0 {
                    return (shown, 0);
                }
                if self.output_flag(OCRNL) {
                    shown[0] = b'\n';
                }
                if !self.output_flag(OCRNL) || self.output_flag(ONLRET) {
                    self.column = 0;
                    self.line_column = 0;
                }
            }
            b'\t' => {
                let width = 8 - (self.column & 7);
                self.column += width;
                if self.settings.oflag & XTABS == XTABS {
                    return ([b' '; LONGEST], width as usize);
                }
            }
            0x08 => self.column = self.column.saturating_sub(1),
            _ if is_control(byte) => {}
            _ => {
                if self.output_flag(OLCUC) {
                    shown[0] = upper(byte);
                }
                if !self.is_continuation(byte) {
                    self.column += 1;
                }
            }
        }
        (shown, 1)
    }

    /// Takes what a program writes, as far as there is room. Returns how many
    /// bytes that was.
    pub fn write(&mut self, bytes: &[u8]) -> usize {
        if self.is_stopped {
            return 0;
        }
        self.show_echoes();
        if !self.output_flag(OPOST) {
            return self.output.push(bytes);
        }
        const UNUSUAL: u32 = OLCUC | OCRNL | ONOCR | ONLRET | XTABS;
        if self.settings.oflag & (UNUSUAL | ONLCR) == ONLCR {
            return self.write_lines(bytes);
        }
        for (count, &byte) in bytes.iter().enumerate() {
            if self.output.room() < LONGEST {
                return count;
            }
            let (shown, len) = self.translate(byte);
            self.output.push(&shown[..len]);
        }
        bytes.len()
    }

    /// Like `write`, for the usual settings: only `\n` needs a change.
    fn write_lines(&mut self, bytes: &[u8]) -> usize {
        let mut done = 0;
        while done < bytes.len() {
            let rest = &bytes[done..];
            let line = &rest[..find(b'\n', rest)];
            let count = self.output.push(line);
            done += count;
            let has_end = count == line.len() && count < rest.len();
            if !has_end || self.output.room() < 2 {
                self.pass(&line[..count]);
                break;
            }
            self.output.push(b"\r\n");
            self.column = 0;
            self.line_column = 0;
            done += 1;
        }
        done
    }

    /// Moves the cursor over a part of a line.
    fn pass(&mut self, line: &[u8]) {
        for &byte in line {
            match byte {
                b'\t' => self.column = (self.column | 7) + 1,
                b'\r' => {
                    self.column = 0;
                    self.line_column = 0;
                }
                0x08 => self.column = self.column.saturating_sub(1),
                _ if is_control(byte) || self.is_continuation(byte) => {}
                _ => self.column += 1,
            }
        }
    }

    /// Is there anything for the other end of the terminal?
    pub fn has_output(&self) -> bool {
        self.output.len() > 0
    }

    pub fn output_len(&self) -> usize {
        self.output.len()
    }

    /// Is there so much room that it is worth waking a program for?
    pub fn has_much_output_room(&self) -> bool {
        !self.is_stopped && self.output.room() >= OUTPUT / 2
    }

    /// Moves output to the other end of the terminal.
    pub fn take_output(&mut self, to: &mut Output) -> Result<()> {
        let was_full = self.output.room() < LONGEST;
        self.output.pop(self.output.end, to)?;
        if was_full {
            self.show_echoes();
        }
        Ok(())
    }

    pub fn drop_output(&mut self) {
        self.output.end = self.output.end.min(self.output.start + KEPT_OUTPUT as u64);
        self.events |= OUTPUT_DROPPED;
    }

    /// For the other end of the terminal: what it has not read yet.
    pub fn drop_all_output(&mut self) {
        self.output.start = self.output.end;
    }

    /// Writes a byte as it is, also after Ctrl-S. Only a program that stopped the
    /// output also stops this.
    pub fn send(&mut self, byte: u8) {
        if !self.is_held {
            self.output.push(&[byte]);
        }
    }

    pub fn stop(&mut self) {
        if !self.is_stopped {
            self.is_stopped = true;
            self.events = self.events & !STARTED | STOPPED;
        }
    }

    pub fn start(&mut self) {
        if self.is_stopped && !self.is_held {
            self.is_stopped = false;
            self.events = self.events & !STOPPED | STARTED;
        }
    }

    /// Stops or starts the output for a program. As on Linux, echoes that waited are
    /// only shown with the next input or output.
    pub fn hold(&mut self, is_held: bool) {
        if replace(&mut self.is_held, is_held) != is_held {
            if is_held { self.stop() } else { self.start() }
        }
    }

    // --- Echo

    /// Writes the list of echoes to the output, as far as possible.
    fn show_echoes(&mut self) {
        self.tried_echoes = self.echoes.end;
        while !self.is_stopped && self.echoes.len() > 0 && self.output.room() >= LONGEST {
            self.show_echo();
        }
        while self.echoes.len() >= MAX_ECHOES {
            self.echoes.start += self.next_echo_len();
        }
    }

    /// How many bytes the oldest entry of the list has.
    fn next_echo_len(&self) -> u64 {
        let start = self.echoes.start;
        match self.echoes.get(start) {
            OPERATION if self.echoes.get(start + 1) == ERASE_TAB => 3,
            OPERATION => 2,
            _ => 1,
        }
    }

    fn show_echo(&mut self) {
        let start = self.echoes.start;
        let [byte, operation, columns] = [0, 1, 2].map(|index| self.echoes.get(start + index));
        self.echoes.start += self.next_echo_len();
        if byte != OPERATION {
            if self.output_flag(OPOST) {
                let (shown, len) = self.translate(byte);
                self.output.push(&shown[..len]);
            } else {
                self.output.push(&[byte]);
            }
            return;
        }
        match operation {
            MOVE_BACK => self.column = self.column.saturating_sub(1),
            NOTE_LINE_START => self.line_column = self.column,
            ERASE_TAB => {
                let before = if columns & AFTER_TAB != 0 { 0 } else { self.line_column };
                let count = 8 - (columns as u32 + before & 7);
                self.column = self.column.saturating_sub(count);
                self.output.push(&[8; LONGEST][..count as usize]);
            }
            OPERATION => {
                self.column += 1;
                self.output.push(&[byte]);
            }
            control => {
                self.column += 2;
                self.output.push(&[b'^', control ^ 64]);
            }
        }
    }

    fn add_echo(&mut self, entry: &[u8]) {
        if self.echoes.len() >= MAX_ECHOES {
            self.show_echoes();
        }
        self.echoes.push(entry);
    }

    /// Shows a byte that does something on the screen.
    fn echo_as_is(&mut self, byte: u8) {
        self.add_echo(if byte == OPERATION { &[OPERATION; 2] } else { slice::from_ref(&byte) });
    }

    /// Shows a byte that the user typed.
    fn echo(&mut self, byte: u8) {
        if is_control(byte) && byte != b'\t' && self.flag(ECHOCTL) {
            self.add_echo(&[OPERATION, byte]);
        } else {
            self.echo_as_is(byte);
        }
    }

    fn echo_all(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.echo_as_is(byte);
        }
    }

    /// Ends what ECHOPRT began.
    fn finish_erasing(&mut self) {
        if self.is_erasing {
            self.echo_as_is(b'/');
            self.is_erasing = false;
        }
    }

    /// Notes where the line begins on the screen.
    fn note_line_start(&mut self) {
        if self.complete == self.input.end {
            self.add_echo(&[OPERATION, NOTE_LINE_START]);
        }
    }

    // --- Input

    /// Is there room for whatever one more byte turns into?
    pub fn has_input_room(&self) -> bool {
        self.input.room() >= 2
    }

    /// Takes what was typed. It stops when there is no more room, and after a
    /// byte that stands for a signal.
    pub fn receive(&mut self, bytes: &[u8]) -> Received {
        const CHANGES: u32 = ISTRIP | IUCLC | IGNCR | ICRNL | INLCR | IXON | PARMRK;
        if !self.input_flag(CHANGES) && !self.flag(ICANON | ISIG | ECHO) {
            return Received { count: self.input.push(bytes), signal: 0 };
        }
        let received = self.receive_all(bytes);
        // As on Linux, older echoes that had to wait then need new ones to go on.
        if self.flag(ECHO | ECHONL) && self.tried_echoes != self.echoes.end {
            self.show_echoes();
        }
        received
    }

    fn receive_all(&mut self, bytes: &[u8]) -> Received {
        for (index, &byte) in bytes.iter().enumerate() {
            if !self.has_input_room() {
                return Received { count: index, signal: 0 };
            }
            let signal = self.receive_byte(byte);
            if signal != 0 {
                return Received { count: index + 1, signal };
            }
            if self.echoes.len() >= MANY_ECHOES {
                self.show_echoes();
            }
        }
        Received { count: bytes.len(), signal: 0 }
    }

    /// Handles one byte. Returns the signal that it stands for, or 0.
    fn receive_byte(&mut self, mut byte: u8) -> i32 {
        if self.is_by_line() && self.input.end - self.complete >= MAX_LINE {
            // The line is full. The new byte takes the place of the last one, so
            // that the line can still be erased or ended.
            self.input.end -= 1;
        }
        if self.input_flag(ISTRIP) {
            byte &= 0x7f;
        }
        if self.input_flag(IUCLC) && self.flag(IEXTEN) {
            byte = lower(byte);
        }
        if replace(&mut self.is_literal, false) {
            self.start_with_any();
            self.receive_ordinary(byte);
            return 0;
        }
        if self.flag(EXTPROC) {
            self.append(byte);
            return 0;
        }
        if self.input_flag(IXON) {
            if self.is(byte, VSTART) {
                self.start();
                self.show_echoes();
                return 0;
            }
            if self.is(byte, VSTOP) {
                self.stop();
                return 0;
            }
        }
        if self.flag(ISIG) {
            for (index, signal) in [(VINTR, SIGINT), (VQUIT, SIGQUIT), (VSUSP, SIGTSTP)] {
                if self.is(byte, index) {
                    self.receive_signal(byte);
                    return signal;
                }
            }
        }
        self.start_with_any();
        let mut is_line_end = false;
        match byte {
            b'\r' if self.input_flag(IGNCR) => return 0,
            b'\r' if self.input_flag(ICRNL) => {
                byte = b'\n';
                is_line_end = true;
            }
            b'\n' if self.input_flag(INLCR) => byte = b'\r',
            _ => {}
        }
        if self.flag(ICANON) && self.edit(byte) {
            return 0;
        }
        if is_line_end {
            // Only a real newline is shown as ^J.
            if self.flag(ECHO) {
                self.finish_erasing();
                self.echo_as_is(byte);
            }
            self.append(byte);
        } else {
            self.receive_ordinary(byte);
        }
        0
    }

    /// With IXANY, every byte does what Ctrl-Q does.
    fn start_with_any(&mut self) {
        if self.is_stopped && !self.is_held && self.input_flag(IXON) && self.input_flag(IXANY) {
            self.start();
            self.show_echoes();
        }
    }

    fn receive_ordinary(&mut self, byte: u8) {
        if self.flag(ECHO) {
            self.finish_erasing();
            self.note_line_start();
            self.echo(byte);
        }
        self.append_marked(byte);
    }

    fn receive_signal(&mut self, byte: u8) {
        if !self.flag(NOFLSH) {
            self.echoes.start = self.echoes.end;
            self.drop_output();
            self.drop_input();
        }
        if self.input_flag(IXON) {
            self.start();
        }
        if self.flag(ECHO) {
            self.echo(byte);
        } else {
            self.show_echoes();
        }
    }

    /// Handles the characters that edit or end a line. Returns whether this was
    /// one of them.
    fn edit(&mut self, byte: u8) -> bool {
        let is_extended = self.flag(IEXTEN);
        if self.is(byte, VERASE) || self.is(byte, VKILL) || self.is(byte, VWERASE) && is_extended {
            self.erase(byte);
        } else if self.is(byte, VLNEXT) && is_extended {
            self.is_literal = true;
            if self.flag(ECHO) {
                self.finish_erasing();
                if self.flag(ECHOCTL) {
                    self.echo_all(b"^\x08");
                }
            }
        } else if self.is(byte, VREPRINT) && is_extended && self.flag(ECHO) {
            self.finish_erasing();
            self.echo(byte);
            self.echo_as_is(b'\n');
            for number in self.complete..self.input.end {
                self.echo(self.input.get(number));
            }
        } else if byte == b'\n' {
            if self.flag(ECHO | ECHONL) {
                self.echo_as_is(byte);
            }
            self.end_line(byte);
        } else if self.is(byte, VEOF) {
            // The program does not see this byte, only that the line has ended.
            self.end_line(0);
        } else if self.is(byte, VEOL) || self.is(byte, VEOL2) && is_extended {
            if self.flag(ECHO) {
                self.note_line_start();
                self.echo(byte);
            }
            if byte == 0xff && self.input_flag(PARMRK) {
                self.append(byte);
            }
            self.end_line(byte);
        } else {
            return false;
        }
        true
    }

    /// Removes a character, a word, or the whole line.
    fn erase(&mut self, byte: u8) {
        if self.input.end == self.complete {
            return;
        }
        let is_kill = !self.is(byte, VERASE) && !self.is(byte, VWERASE);
        if is_kill && !self.flag(ECHO) {
            self.input.end = self.complete;
            return;
        }
        if is_kill && self.settings.lflag & (ECHOK | ECHOKE | ECHOE) != ECHOK | ECHOKE | ECHOE {
            self.input.end = self.complete;
            self.finish_erasing();
            self.echo(byte);
            if self.flag(ECHOK) {
                self.echo_as_is(b'\n');
            }
            return;
        }
        let is_word = !is_kill && !self.is(byte, VERASE);
        let mut in_word = false;
        while self.input.end > self.complete {
            // A character can be several bytes.
            let mut start = self.input.end - 1;
            while self.is_continuation(self.input.get(start)) && start > self.complete {
                start -= 1;
            }
            let first = self.input.get(start);
            if self.is_continuation(first) {
                break;
            }
            if is_word {
                if is_part_of_word(first) {
                    in_word = true;
                } else if in_word {
                    break;
                }
            }
            let end = replace(&mut self.input.end, start);
            if self.flag(ECHO) {
                self.show_erased(start, end, !is_word && !is_kill);
            }
            if !is_word && !is_kill {
                break;
            }
        }
        if self.input.end == self.complete && self.flag(ECHO) {
            self.finish_erasing();
        }
    }

    /// Takes a character off the screen, that was in the input from `start` to `end`.
    fn show_erased(&mut self, start: u64, end: u64, is_single: bool) {
        let first = self.input.get(start);
        if self.flag(ECHOPRT) {
            if !self.is_erasing {
                self.echo_as_is(b'\\');
                self.is_erasing = true;
            }
            self.echo(first);
            for number in start + 1..end {
                self.echo_as_is(self.input.get(number));
                self.add_echo(&[OPERATION, MOVE_BACK]);
            }
        } else if is_single && !self.flag(ECHOE) {
            self.echo(self.settings.cc[VERASE as usize]);
        } else if first == b'\t' {
            self.show_erased_tab(start);
        } else {
            let shown_as_two = is_control(first) && self.flag(ECHOCTL);
            if shown_as_two {
                self.echo_all(b"\x08 \x08");
            }
            if shown_as_two || !is_control(first) {
                self.echo_all(b"\x08 \x08");
            }
        }
    }

    /// How far a tab moved the cursor depends on what is before it in the line, and on
    /// where the line began.
    fn show_erased_tab(&mut self, tab: u64) {
        let mut width = 0u8;
        let mut follows_tab = 0;
        for number in (self.complete..tab).rev() {
            let byte = self.input.get(number);
            if byte == b'\t' {
                follows_tab = AFTER_TAB;
                break;
            }
            if is_control(byte) {
                width = width.wrapping_add(if self.flag(ECHOCTL) { 2 } else { 0 });
            } else if !self.is_continuation(byte) {
                width = width.wrapping_add(1);
            }
        }
        self.add_echo(&[OPERATION, ERASE_TAB, width & 7 | follows_tab]);
    }

    fn is_continuation(&self, byte: u8) -> bool {
        self.input_flag(IUTF8) && byte & 0xc0 == 0x80
    }

    // --- Reading

    /// How many bytes a program can read now, as FIONREAD says.
    pub fn readable(&self) -> usize {
        if !self.is_by_line() {
            return self.input.len();
        }
        let is_hidden = |number: &u64| self.is_marked(*number) && self.input.get(*number) == 0;
        let hidden = (self.input.start..self.complete).filter(is_hidden).count();
        (self.complete - self.input.start) as usize - hidden
    }

    /// Is there anything that a program could read?
    pub fn has_input(&self) -> bool {
        if self.is_by_line() { self.complete != self.input.start } else { self.input.len() > 0 }
    }

    /// Is there enough for `poll`? Linux only looks at VMIN if there is no VTIME, and then
    /// also if ICANON is set together with EXTPROC.
    pub fn is_ready(&self) -> bool {
        let [least, time] = [VMIN, VTIME].map(|index| self.settings.cc[index as usize]);
        let least = if time > 0 { 1 } else { least.max(1) };
        if self.is_by_line() { self.has_input() } else { self.input.len() >= least as usize }
    }

    /// VMIN and VTIME, which only count without ICANON.
    fn minimum(&self) -> [u8; 2] {
        if self.flag(ICANON) { [1, 0] } else { [VMIN, VTIME].map(|index| self.settings.cc[index as usize]) }
    }

    /// Is there enough for a `read` with this much room?
    pub fn wanted(&self, room: usize) -> Wanted {
        if self.is_by_line() {
            return Wanted { is_met: self.has_input(), count: 0, least: 1, time: 0 };
        }
        let [least, time] = self.minimum();
        let count = self.input.len();
        let least = (least as usize).min(room);
        let is_met = if least > 0 { count >= least } else { count > 0 || time == 0 };
        Wanted { is_met, count, least, time }
    }

    /// Moves input to a program: at most one line, or all there is.
    pub fn read(&mut self, to: &mut Output) -> Result<()> {
        if !self.is_by_line() {
            // With EXTPROC, Ctrl-D arrives as it is, and still means the end.
            let is_end =
                self.flag(ICANON) && self.input.len() == 1 && self.is(self.input.get(self.input.start), VEOF);
            if is_end {
                self.input.start = self.input.end;
                return Ok(());
            }
            return self.input.pop(self.input.end, to);
        }
        // Look one byte further than there is room for. If that is where Ctrl-D
        // ended the line, then the next call must not see it again.
        let limit = self.complete.min(self.input.start + to.room() as u64 + 1);
        let mut end = self.input.start;
        while end < limit && !self.is_marked(end) {
            end += 1;
        }
        let has_end = end < limit;
        let hides_end = has_end && self.input.get(end) == 0;
        self.input.pop(if has_end && !hides_end { end + 1 } else { end }, to)?;
        if hides_end {
            self.input.start = end + 1;
        }
        if has_end && self.input.start > end {
            self.unmark(end);
        }
        Ok(())
    }
}

/// Are Ctrl-S and Ctrl-Q what they usually are? Then the other end can handle them.
fn has_usual_flow_control(settings: &Termios) -> bool {
    settings.iflag & IXON != 0 && settings.cc[VSTART as usize] == 17 && settings.cc[VSTOP as usize] == 19
}

// Linux takes bytes for Latin-1 here, in which most letters with accents come after
// 0xBF, in the same order as the others. 0xD7 and 0xF7 are signs.
fn lower(byte: u8) -> u8 {
    if matches!(byte, b'A'..=b'Z' | 0xc0..=0xd6 | 0xd8..=0xde) { byte + 32 } else { byte }
}

fn upper(byte: u8) -> u8 {
    if matches!(byte, b'a'..=b'z' | 0xdf..=0xf6 | 0xf8..=0xff) { byte - 32 } else { byte }
}

/// What Linux calls a control character.
fn is_control(byte: u8) -> bool {
    byte < 32 || byte == 127
}

/// In UTF-8, the bytes from 0xC0 on are those that a longer character begins with.
fn is_part_of_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 0xc0 && byte != 0xd7 && byte != 0xf7
}

/// The index of the first `wanted`, or the length if there is none. Looks at
/// eight bytes at a time, because this runs over everything that programs print.
fn find(wanted: u8, bytes: &[u8]) -> usize {
    const ONES: u64 = u64::MAX / 0xff;
    let (blocks, rest) = bytes.as_chunks::<8>();
    for (index, block) in blocks.iter().enumerate() {
        let differs = u64::from_le_bytes(*block) ^ ONES * wanted as u64;
        let found = differs.wrapping_sub(ONES) & !differs & ONES << 7;
        if found != 0 {
            return index * 8 + found.trailing_zeros() as usize / 8;
        }
    }
    let start = blocks.len() * 8;
    start + rest.iter().position(|&byte| byte == wanted).unwrap_or(rest.len())
}
