//! Writes lines of a terminal as text with colors.

use crate::extras::{Extras, SPACE};
use avt::{Cell, Color, Pen, Row};

/// The text begins and ends without colors. Empty cells at the end are left out. `goes_on` says
/// that the line begins above this row.
pub fn paint(row: &Row, extras: &Extras, goes_on: bool) -> String {
    let cells = row.cells();
    let is_empty = |cell: &Cell| is_blank(cell) && cell.pen().background().is_none();
    let end = match cells.iter().rposition(|cell| !is_empty(cell)) {
        // The next row belongs to the same line, so every cell counts.
        _ if row.wraps_to_next() => cells.len(),
        Some(last) => last + 1,
        None => 0,
    };
    let mut text = String::with_capacity(end);
    let mut pen = Pen::default();
    // The second half of a wide character has no width.
    for cell in cells[..end].iter().filter(|cell| cell.width() > 0) {
        let next = if is_blank(cell) { look_of_blank(&pen, cell.pen()) } else { *cell.pen() };
        if next != pen {
            pen = next;
            text += &look(&pen);
        }
        match extras.text(cell.char()) {
            Some(all) => text += all,
            None => text.push(cell.char()),
        }
    }
    if !pen.is_default() {
        text += "\x1b[0m";
    }
    if goes_on && end < cells.len() && cells[0].pen().background().is_some() {
        // If the screen moves up for this row, all of it gets the background of its first cell.
        text += "\x1b[K";
    }
    text
}

/// Whether there is nothing to see but the background.
fn is_blank(cell: &Cell) -> bool {
    let is_space = cell.char() == ' ' || cell.char() == SPACE && !shows_spaces(cell.pen());
    is_space && cell.width() == 1
}

fn shows_spaces(pen: &Pen) -> bool {
    pen.is_inverse() || pen.is_underline() || pen.is_strikethrough()
}

/// `now` is what the text before it looks like, and best stays as it is.
fn look_of_blank(now: &Pen, pen: &Pen) -> Pen {
    if !shows_spaces(now) && now.background() == pen.background() {
        return *now;
    }
    let mut pen = *pen;
    pen.unset_inverse();
    pen.unset_underline();
    pen.unset_strikethrough();
    pen
}

/// The last character of a line that is full, and its column.
pub fn last_character(row: &Row, extras: &Extras) -> (usize, String) {
    let cells = row.cells();
    let column = cells.iter().rposition(|cell| cell.width() > 0).expect("a line has cells");
    let char = cells[column].char();
    let text = extras.text(char).map_or(char.into(), str::to_owned);
    (column, look(cells[column].pen()) + &text)
}

/// The sequence for colors, and for everything else that text can look like.
pub fn look(pen: &Pen) -> String {
    let mut text = String::from("\x1b[0");
    for (is_on, code) in [
        (pen.is_bold(), 1),
        (pen.is_faint(), 2),
        (pen.is_italic(), 3),
        (pen.is_underline(), 4),
        (pen.is_blink(), 5),
        (pen.is_inverse(), 7),
        (pen.is_strikethrough(), 9),
    ] {
        if is_on {
            text += &format!(";{code}");
        }
    }
    for (color, base) in [(pen.foreground(), 30), (pen.background(), 40)] {
        text += &match color {
            None => continue,
            Some(Color::Indexed(number @ 0..8)) => format!(";{}", base + number),
            Some(Color::Indexed(number @ 8..16)) => format!(";{}", base + 52 + number),
            Some(Color::Indexed(number)) => format!(";{};5;{number}", base + 8),
            Some(Color::RGB(color)) => {
                format!(";{};2;{};{};{}", base + 8, color.r, color.g, color.b)
            }
        };
    }
    text.push('m');
    text
}
