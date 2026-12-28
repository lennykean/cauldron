//! What `avt` knows about a terminal, apart from the text in it. It has no methods for that, but it
//! can write down everything, and this reads it.

use crate::paint::look;
use avt::ansi::{DecMode, Function, Parser};
use avt::{ScreenKind, Terminal};

#[derive(Default)]
pub struct State {
    /// Where the main screen goes on when the other one closes.
    pub main: Place,
    /// What `ESC 8` brings back, on the main screen and on the other one.
    pub saved: [Option<Place>; 2],
    /// The first and the last line of the part that scrolls, if that is not the whole screen.
    margins: Option<(u16, u16)>,
    pub cursor: Place,
    /// Sequences for everything else, such as a hidden cursor.
    pub modes: String,
}

/// Where the cursor is, counted from 1, and what the text looks like that comes there.
#[derive(Clone, Default)]
pub struct Place {
    pub row: u16,
    pub column: u16,
    pub look: String,
    /// The line is full. The next character goes to the one after it.
    pub is_after: bool,
    /// Programs count lines from the margin, and cannot leave the part that scrolls.
    has_origin: bool,
}

impl State {
    pub fn of(terminal: &Terminal) -> Self {
        let dump = terminal.dump();
        let mut state = State::default();
        let mut place = Place::default();
        let mut screen = 0;
        for function in Parser::new().feed(&dump) {
            match function {
                Function::Decrsps(cursor) => {
                    place.row = cursor.row;
                    place.column = cursor.col;
                    place.is_after = cursor.pending_wrap;
                    place.has_origin = cursor.origin_mode;
                }
                Function::Sgr(_) => place.look = look_of(function),
                Function::Decsc => state.saved[screen] = Some(place.clone()),
                Function::Decset(modes) if modes.as_slice() == [DecMode::AltScreenBuffer] => {
                    state.main = place.clone();
                    screen = 1;
                }
                Function::Decrst(modes) if modes.as_slice() == [DecMode::AltScreenBuffer] => {
                    screen = 0;
                }
                Function::Decstbm(top, bottom) => state.margins = Some((top, bottom)),
                _ => {}
            }
        }
        state.cursor = place;
        // The place of the cursor is the last sequence of its kind. After it come the look, which is
        // in a form that not every terminal reads in the same way, and the modes.
        let rest = dump.rsplit_once('\u{9c}').map_or("", |(_, rest)| rest);
        state.modes = rest.split_once('m').map_or("", |(_, modes)| modes).into();
        if terminal.active_screen_kind() == ScreenKind::Primary {
            state.saved[1] = None;
        }
        state
    }

    /// Brings the cursor to its place. A terminal is only at the end of a full line after it has
    /// printed the last character, so that is needed too.
    pub fn place_cursor(&self, last: Option<(usize, String)>) -> String {
        let Place { row, column, look, has_origin, .. } = &self.cursor;
        let mut text = String::new();
        if let Some((top, bottom)) = self.margins {
            text += &format!("\x1b[{top};{bottom}r");
        }
        let mut row = *row;
        if *has_origin {
            text += "\x1b[?6h";
            row = (row + 1).saturating_sub(self.margins.map_or(1, |(top, _)| top));
        }
        let (column, last) = last.unwrap_or((usize::from(*column) - 1, String::new()));
        text + &format!("\x1b[{row};{}H{last}{look}", column + 1)
    }
}

impl Place {
    pub fn go(&self) -> String {
        format!("\x1b[{};{}H{}", self.row, self.column, self.look)
    }
}

fn look_of(function: Function<'_>) -> String {
    let mut terminal = Terminal::new(1, 1).expect("it is not 0");
    terminal.execute(function);
    terminal.feed(".");
    let pen = terminal.screen().row(0).map(|row| *row.cells()[0].pen()).unwrap_or_default();
    look(&pen)
}
