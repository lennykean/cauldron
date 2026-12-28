//! What a terminal shows, for people who look at it later.
//!
//! A program writes its output once. Whoever opens its terminal afterwards has missed that, and the
//! bytes themselves are of little use: there can be any number of them, a program asks the terminal
//! questions in between, and one that fills the screen only draws what has changed. So a [`Screen`]
//! reads the output as a terminal does, and [`Screen::picture`] writes down what is there now.
//!
//! `avt` has the cells and the cursor. It does not care about anything else that programs switch on
//! or tell a terminal, such as the mouse, the keyboard and the title. `scanner.rs` finds these
//! sequences, and `modes.rs` and `status.rs` remember them.

#![forbid(unsafe_code)]

mod answer;
mod extras;
mod history;
mod modes;
mod paint;
mod scanner;
mod state;
mod status;
#[cfg(test)]
mod tests;

pub use answer::is_answer;
use avt::observer::{Observation, Observer};
use avt::{Row, ScreenKind, Terminal};
use extras::{Extras, SPACE, is_stand_in};
use history::History;
use modes::Modes;
use paint::{last_character, paint};
use scanner::{Piece, Scanner};
use state::State;
use status::Reports;
use std::mem;
use unicode_width::UnicodeWidthChar;
use wci_api::terminals::Status;

/// How many bytes `avt` gets at once. A line needs far more memory there than in the history.
const PIECE: usize = 4096;
/// So many lines above the screen stay in `avt`. They come back when the window grows.
const ABOVE: usize = 64;
/// The longest title, and the longest sequence that is remembered, in bytes.
const LONGEST_TITLE: usize = 1024;
const LONGEST_SEQUENCE: usize = 8192;
/// The longest letter with all its accents.
const LONGEST_LETTER: usize = 64;
/// How many bytes of answers can wait for the program. Usually, somebody takes them at once.
const LONGEST_ANSWERS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Size {
    pub rows: u16,
    pub columns: u16,
}

impl Size {
    /// If nobody has said the size, it is the one that terminals always had.
    fn or_usual(self) -> (usize, usize) {
        let or = |size: u16, usual| if size == 0 { usual } else { usize::from(size) };
        (or(self.columns, 80), or(self.rows, 24))
    }
}

pub struct Screen {
    terminal: Terminal,
    scanner: Scanner,
    /// The beginning of a character whose other bytes have not arrived yet.
    cut: Vec<u8>,
    held: Held,
    extras: Extras,
    /// The text may be underlined, for example, so that one can see spaces.
    spaces_show: bool,
    history: History,
    modes: Modes,
    title: String,
    reports: Reports,
    now: u64,
    answers: Answers,
    /// The last thing was a question whose answer looks the same. If the terminal shows what is
    /// typed, the answer comes back, and must not get another one.
    was_asked: bool,
    is_empty: bool,
    has_news: bool,
}

/// What has arrived last. `avt` does not get it yet, because more can belong to it.
#[derive(Default)]
struct Held {
    /// The sequences with which a shell says where its prompt, the command and the output begin.
    /// They are at the place of the character that comes next.
    marks: String,
    /// The same for the main screen, while a program shows the other one.
    main_marks: String,
    /// The last letter. Accents can follow.
    letter: String,
}

/// What a terminal says when a program asks it something.
#[derive(Default)]
struct Answers {
    all: String,
    /// Without what every terminal can say.
    own: String,
}

/// Lines that leave the main screen become text, which is much smaller.
struct Leaving<'a> {
    history: &'a mut History,
    extras: &'a Extras,
}

impl Observer for Leaving<'_> {
    type Output = ();

    fn evicted(&mut self, _: &mut Observation<'_>, row: &Row) {
        let text = paint(row, self.extras, self.history.goes_on());
        self.history.push(text, row.wraps_to_next());
    }

    fn end(&mut self, _: &mut Observation<'_>) {}
}

impl Screen {
    /// `history` says how much is kept of the lines that have left the screen, in bytes.
    pub fn new(size: Size, history: usize) -> Self {
        Screen {
            terminal: new_terminal(size.or_usual()),
            scanner: Scanner::default(),
            cut: Vec::new(),
            held: Held::default(),
            extras: Extras::default(),
            spaces_show: false,
            history: History::new(history),
            modes: Modes::default(),
            title: String::new(),
            reports: Reports::default(),
            now: 0,
            answers: Answers::default(),
            was_asked: false,
            is_empty: true,
            has_news: false,
        }
    }

    pub fn size(&self) -> Size {
        let (columns, rows) = self.terminal.size();
        let number = |size| u16::try_from(size).unwrap_or(u16::MAX);
        Size { rows: number(rows), columns: number(columns) }
    }

    pub fn resize(&mut self, size: Size) {
        let (columns, rows) = size.or_usual();
        self.release();
        let leaving = Leaving { history: &mut self.history, extras: &self.extras };
        self.terminal.resize_with(columns, rows, leaving);
    }

    /// The title that the program has given to the terminal.
    pub fn title(&self) -> &str {
        &self.title
    }

    /// What programs say about their work. The newest is the last.
    pub fn status(&self) -> impl Iterator<Item = &Status> {
        self.reports.iter()
    }

    /// When the output comes that is written next, in milliseconds since 1970.
    pub fn set_time(&mut self, now: u64) {
        self.now = now;
    }

    /// The program has ended, so it is not at work any more.
    pub fn end(&mut self) {
        self.has_news |= self.reports.program_has_ended();
    }

    /// Whether the title or the status is another one since the last call.
    pub fn take_news(&mut self) -> bool {
        mem::take(&mut self.has_news)
    }

    /// What to type in for the program, because it has asked what the terminal can do, or where the
    /// cursor is. If other terminals show the same output, it is only what they do not know.
    pub fn take_answers(&mut self, has_others: bool) -> String {
        let Answers { all, own } = mem::take(&mut self.answers);
        if has_others { own } else { all }
    }

    fn answer(&mut self, text: &str, is_own: bool) {
        if self.answers.all.len() < LONGEST_ANSWERS {
            self.answers.all += text;
            if is_own {
                self.answers.own += text;
            }
        }
    }

    /// Reads output, as a terminal does.
    pub fn write(&mut self, data: &[u8]) {
        self.is_empty &= data.is_empty();
        for piece in data.chunks(PIECE) {
            let text = self.decode(piece);
            let mut rest = text.as_str();
            while !rest.is_empty() {
                let (piece, after) = self.scanner.next(rest);
                match piece {
                    Some(Piece::Text(text)) => {
                        self.print(text);
                        self.was_asked = false;
                    }
                    Some(Piece::Sequence(sequence)) => {
                        self.obey(&sequence);
                        self.was_asked = sequence.starts_with("\x1b]7501;?");
                    }
                    None => {}
                }
                rest = after;
            }
        }
    }

    fn decode(&mut self, data: &[u8]) -> String {
        let mut bytes = mem::take(&mut self.cut);
        bytes.extend_from_slice(data);
        let mut text = String::with_capacity(bytes.len());
        let mut chunks = bytes.utf8_chunks().peekable();
        while let Some(chunk) = chunks.next() {
            text.push_str(chunk.valid());
            let is_cut = chunks.peek().is_none()
                && str::from_utf8(chunk.invalid()).is_err_and(|error| error.error_len().is_none());
            if is_cut {
                // The rest of this character comes with the next bytes.
                self.cut = chunk.invalid().to_vec();
            } else if !chunk.invalid().is_empty() {
                text.push(char::REPLACEMENT_CHARACTER);
            }
        }
        // Some of these begin sequences in terminals that are older than UTF-8, but not in xterm.js.
        let is_control = |char| ('\u{80}'..='\u{9f}').contains(&char);
        if !text.is_ascii() && text.contains(|char| is_control(char) || is_stand_in(char)) {
            text = text.replace(is_control, "").replace(is_stand_in, "\u{fffd}");
        }
        text
    }

    fn print(&mut self, mut text: &str) {
        let is_accent = |char: char| char >= '\u{300}' && char.width() == Some(0);
        while !text.is_empty() {
            let end = text.find(|char| !is_accent(char)).unwrap_or(text.len());
            let (accents, rest) = text.split_at(end);
            let letter = &mut self.held.letter;
            if !letter.is_empty() && letter.len() + accents.len() <= LONGEST_LETTER {
                *letter += accents;
            }
            // Nearly all text is ASCII, and needs no closer look.
            let end = if rest.is_ascii() { None } else { rest.find(is_accent) };
            let (now, rest) = rest.split_at(end.unwrap_or(rest.len()));
            self.pass(now);
            text = rest;
        }
    }

    /// Passes on text without accents, except for its last letter.
    fn pass(&mut self, text: &str) {
        let mut text = text;
        if !self.held.marks.is_empty() || !self.held.letter.is_empty() && !text.is_empty() {
            self.release();
            text = self.pass_marked(text);
        }
        let last = text.chars().next_back().filter(|last| !last.is_control());
        let (now, letter) = text.split_at(text.len() - last.map_or(0, char::len_utf8));
        if !text.is_empty() {
            self.release();
            self.feed_text(now);
            self.held.letter += letter;
        }
    }

    /// If there are marks, they belong to the first letter. Returns what comes after it.
    fn pass_marked<'a>(&mut self, text: &'a str) -> &'a str {
        let first = text.char_indices().find(|(_, char)| !char.is_control());
        let Some((at, letter)) = first.filter(|_| !self.held.marks.is_empty()) else { return text };
        self.feed_text(&text[..at]);
        self.held.letter.push(letter);
        &text[at + letter.len_utf8()..]
    }

    /// Nothing else can belong to the last letter now.
    fn release(&mut self) {
        let letter = mem::take(&mut self.held.letter);
        let Some(base) = letter.chars().next() else { return };
        if self.held.marks.is_empty() && letter.len() == base.len_utf8() {
            return self.feed_text(&letter);
        }
        let screens = [self.terminal.primary_screen(), self.terminal.screen()];
        let cells = screens.into_iter().flat_map(|it| it.all_rows()).flat_map(|row| row.cells());
        let all = mem::take(&mut self.held.marks) + &letter;
        let char = self.extras.stand_in(all, base, cells.map(|cell| cell.char()));
        self.feed(char.encode_utf8(&mut [0; 4]));
    }

    fn feed_text(&mut self, text: &str) {
        if self.spaces_show && text.contains(' ') {
            self.feed(&text.replace(' ', SPACE.encode_utf8(&mut [0; 4])));
        } else {
            self.feed(text);
        }
    }

    fn feed(&mut self, text: &str) {
        let leaving = Leaving { history: &mut self.history, extras: &self.extras };
        self.terminal.feed_with(text, leaving);
    }

    /// Does what a control sequence says.
    fn obey(&mut self, sequence: &str) {
        self.release();
        match &sequence.as_bytes()[1..] {
            [b']', ..] => self.command(sequence),
            [b'[', ..] => {
                self.control(sequence);
                self.feed(sequence);
            }
            [b'c'] => {
                // Everything is as in the beginning.
                self.modes = Modes::default();
                self.held = Held::default();
                self.extras = Extras::default();
                self.spaces_show = false;
                self.history.clear();
                self.terminal = new_terminal(self.terminal.size());
            }
            [b'=' | b'>'] => self.modes.set("keypad", sequence),
            _ => {
                // `ESC 8` also brings back what the text looked like.
                self.spaces_show |= sequence == "\x1b8";
                self.feed(sequence);
            }
        }
    }

    /// `ESC [`, with parameters and a letter.
    fn control(&mut self, sequence: &str) {
        let body = &sequence[2..];
        let Some(letter) = body.chars().next_back() else { return };
        let parameters = &body[..body.len() - letter.len_utf8()];
        let kind = parameters.chars().next().filter(|char| "?<=>".contains(*char));
        let parameters = &parameters[kind.map_or(0, char::len_utf8)..];
        match (kind, letter) {
            (Some('?'), 'h' | 'l') => {
                for mode in parameters.split(';').filter_map(|mode| mode.parse().ok()) {
                    self.switch(mode, letter == 'h');
                }
            }
            (None, 'm') => {
                self.spaces_show &= !matches!(parameters.split(';').next(), Some("" | "0"));
                let mut kinds = parameters.split([';', ':']);
                self.spaces_show |= kinds.any(|kind| ["4", "7", "9", "21"].contains(&kind));
            }
            (None, 'u') => self.spaces_show = true,
            (None, 'p') if parameters == "!" => self.modes.reset(),
            (Some(kind), 'u') => self.modes.change_keyboard(kind, parameters),
            // How keys arrive that have no code of their own.
            (Some('>'), 'm') => self.modes.set("keys", sequence),
            (None, 'q') if parameters.ends_with(' ') => self.modes.set("cursor", sequence),
            (None, 'J') if parameters == "3" => self.forget_history(),
            // The same answers as those of xterm.js. Programs that want to know whether anybody is
            // there wait for the first one.
            (None, 'c') if matches!(parameters, "" | "0") => self.answer("\x1b[?1;2c", false),
            (Some('>'), 'c') if matches!(parameters, "" | "0") => {
                self.answer("\x1b[>0;276;0c", false);
            }
            (None, 'n') if parameters == "5" => self.answer("\x1b[0n", false),
            (None | Some('?'), 'n') if parameters == "6" => {
                let cursor = self.terminal.cursor();
                let column = (cursor.col + 1).min(self.terminal.size().0);
                let kind = kind.map_or("", |_| "?");
                self.answer(&format!("\x1b[{kind}{};{column}R", cursor.row + 1), false);
            }
            _ => {}
        }
    }

    fn switch(&mut self, mode: u16, is_on: bool) {
        match mode {
            // `avt` does not know the oldest one of these.
            47 => {
                self.switch(1047, is_on);
                self.feed(if is_on { "\x1b[?1047h" } else { "\x1b[?1047l" });
            }
            1047 | 1049 => {
                if is_on != self.modes.is_alternate {
                    self.modes.is_alternate = is_on;
                    self.spaces_show = true;
                    // The marks on the main screen wait there. The other one has none.
                    let waiting = mem::take(&mut self.held.main_marks);
                    let marks = mem::replace(&mut self.held.marks, waiting);
                    self.held.main_marks = if is_on { marks } else { String::new() };
                }
            }
            _ => self.modes.switch(mode, is_on),
        }
    }

    /// Somebody has asked for it: `clear` does. `avt` can only do this by beginning again.
    fn forget_history(&mut self) {
        self.history.clear();
        let dump = self.terminal.dump();
        self.terminal = new_terminal(self.terminal.size());
        self.terminal.feed(&dump);
    }

    /// `ESC ]`, with a number and text.
    fn command(&mut self, sequence: &str) {
        if sequence.len() > LONGEST_SEQUENCE {
            return;
        }
        let body = &sequence[2..];
        let body = body.strip_suffix("\x1b\\").or(body.strip_suffix('\x07')).unwrap_or(body);
        let (number, text) = body.split_once(';').unwrap_or((body, ""));
        match number {
            "0" | "2" => {
                let title: String = text.chars().filter(|char| !char.is_control()).collect();
                if title.len() <= LONGEST_TITLE && title != self.title {
                    self.title = title;
                    self.has_news = true;
                }
            }
            // The folder, and how somebody can go on with this program later.
            "7" | "7577" => self.modes.set(number, sequence),
            // How far the program is.
            "9" if text.starts_with("4;") => self.modes.set("progress", sequence),
            // What a shell says about itself, for example `P;Cwd=/app`.
            "633" if text.starts_with("P;") => {
                self.modes.set(text.split('=').next().unwrap_or(text), sequence);
            }
            "133" | "633" => {
                if text.starts_with('A') {
                    self.has_news |= self.reports.program_has_ended();
                }
                let marks = &mut self.held.marks;
                if !self.modes.is_alternate && marks.len() + sequence.len() <= LONGEST_SEQUENCE {
                    *marks += sequence;
                }
            }
            // It asks whether anybody listens to its status.
            "7501" if text.starts_with('?') => {
                if !self.was_asked {
                    self.answer("\x1b]7501;?\x1b\\", true);
                }
            }
            "7501" => self.has_news |= self.reports.read(text, self.now),
            _ => {}
        }
    }

    /// Text and control sequences that make an empty terminal of the same size look like this one,
    /// and do the same with whatever comes next. It has the history too. Nothing in it makes the
    /// terminal answer, or tell anybody anything.
    pub fn picture(&self) -> Vec<u8> {
        if self.is_empty {
            return Vec::new();
        }
        let state = State::of(&self.terminal);
        let is_alternate = self.terminal.active_screen_kind() == ScreenKind::Alternate;
        let mut picture = String::new();
        self.history.write(&mut picture);
        self.draw(&mut picture, ScreenKind::Primary);
        self.modes.write_keyboard(&mut picture, false);
        if is_alternate {
            picture += &state.main.go();
            picture += &self.held.main_marks;
            picture += "\x1b[?1049h\x1b[H\x1b[0m";
            self.draw(&mut picture, ScreenKind::Alternate);
            self.modes.write_keyboard(&mut picture, true);
        }
        if let Some(place) = &state.saved[usize::from(is_alternate)] {
            picture += &place.go();
            picture += "\x1b7";
        }
        let row = self.terminal.screen().row(self.terminal.cursor().row);
        let last = row.filter(|_| state.cursor.is_after).map(|it| last_character(it, &self.extras));
        picture += &state.place_cursor(last);
        picture += &state.modes;
        self.modes.write(&mut picture);
        if !self.title.is_empty() {
            picture += &format!("\x1b]2;{}\x07", self.title);
        }
        self.reports.write(&mut picture);
        picture += &self.held.marks;
        picture += &self.held.letter;
        self.scanner.write_unfinished(&mut picture);
        let mut picture = picture.into_bytes();
        picture.extend(&self.cut);
        picture
    }

    fn draw(&self, picture: &mut String, kind: ScreenKind) {
        let screen = match kind {
            ScreenKind::Primary => self.terminal.primary_screen(),
            ScreenKind::Alternate => self.terminal.screen(),
        };
        // With lines from before, the empty ones at the end count, because they push those away.
        let has_history = kind == ScreenKind::Primary && !self.history.is_empty();
        let fills = has_history || screen.all_rows().count() > screen.visible_rows().len();
        // Between the last line that was written and this one.
        let mut between = String::new();
        let mut goes_on = has_history && self.history.goes_on();
        for row in screen.all_rows() {
            let text = paint(row, &self.extras, goes_on);
            if fills || goes_on || !text.is_empty() {
                *picture += &mem::take(&mut between);
                *picture += &text;
                // A terminal only goes to the next line when something is in it.
                if goes_on && text.is_empty() {
                    picture.push(' ');
                }
            }
            goes_on = row.wraps_to_next();
            if !goes_on {
                between += "\r\n";
            }
        }
    }
}

fn new_terminal((columns, rows): (usize, usize)) -> Terminal {
    Terminal::with_scrollback(columns, rows, Some(ABOVE)).expect("the size is not 0")
}
