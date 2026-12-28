//! Columns, as Go's package `text/tabwriter` aligns them.
//!
//! A tab ends a cell. The cells of a column are as wide as the widest one, but only in lines that
//! follow each other and have this column. What comes after the last tab of a line is not a cell,
//! so it does not make a column wider.

/// Every column is at least `min_width` wide, and at least `padding` wider than its cells.
pub fn align(text: &str, min_width: usize, padding: usize) -> String {
    let (text, last) = match text.rsplit_once('\n') {
        Some((lines, last)) => (lines, last),
        None => return text.replace('\t', ""),
    };
    let lines: Vec<Vec<&str>> = text.split('\n').map(|line| line.split('\t').collect()).collect();
    let mut table =
        Table { lines: &lines, min_width, padding, widths: Vec::new(), out: String::new() };
    table.format(0, lines.len());
    table.out + last
}

struct Table<'a> {
    lines: &'a [Vec<&'a str>],
    min_width: usize,
    padding: usize,
    /// Of the columns to the left.
    widths: Vec<usize>,
    out: String,
}

impl Table<'_> {
    fn format(&mut self, mut from: usize, to: usize) {
        let column = self.widths.len();
        let has_cell = |line: &Vec<&str>| column + 1 < line.len();
        let mut line = from;
        while line < to {
            if !has_cell(&self.lines[line]) {
                line += 1;
                continue;
            }
            self.write(from, line);
            from = line;
            let mut widest = self.min_width;
            while line < to && has_cell(&self.lines[line]) {
                widest = widest.max(width(self.lines[line][column]) + self.padding);
                line += 1;
            }
            self.widths.push(widest);
            self.format(from, line);
            self.widths.pop();
            from = line;
        }
        self.write(from, to);
    }

    fn write(&mut self, from: usize, to: usize) {
        for line in &self.lines[from..to] {
            for (cell, column) in line.iter().zip(0..) {
                self.out.push_str(cell);
                if let Some(wanted) = self.widths.get(column) {
                    let missing = wanted.saturating_sub(width(cell));
                    self.out.extend(std::iter::repeat_n(' ', missing));
                }
            }
            self.out.push('\n');
        }
    }
}

/// How many columns of a terminal the text takes.
pub fn width(text: &str) -> usize {
    if text.is_ascii() {
        return text.bytes().filter(|byte| (0x20..0x7f).contains(byte)).count();
    }
    text.chars().map(char_width).sum()
}

/// Letters of East Asia and emoji take two columns, and marks above other letters none.
pub fn char_width(c: char) -> usize {
    const NONE: &[(u32, u32)] = &[
        (0, 0x1f),
        (0x7f, 0x9f),
        (0x300, 0x36f),
        (0x483, 0x489),
        (0x591, 0x5bd),
        (0x610, 0x61a),
        (0x64b, 0x65f),
        (0x200b, 0x200f),
        (0x2028, 0x202e),
        (0x2060, 0x2063),
        (0x20d0, 0x20f0),
        (0xfe00, 0xfe0f),
        (0xfe20, 0xfe2f),
        (0xfeff, 0xfeff),
        (0xe0100, 0xe01ef),
    ];
    const TWO: &[(u32, u32)] = &[
        (0x1100, 0x115f),
        (0x231a, 0x231b),
        (0x2329, 0x232a),
        (0x23e9, 0x23ec),
        (0x23f0, 0x23f0),
        (0x23f3, 0x23f3),
        (0x25fd, 0x25fe),
        (0x2614, 0x2615),
        (0x2648, 0x2653),
        (0x267f, 0x267f),
        (0x2693, 0x2693),
        (0x26a1, 0x26a1),
        (0x26aa, 0x26ab),
        (0x26bd, 0x26be),
        (0x26c4, 0x26c5),
        (0x26ce, 0x26ce),
        (0x26d4, 0x26d4),
        (0x26ea, 0x26ea),
        (0x26f2, 0x26f3),
        (0x26f5, 0x26f5),
        (0x26fa, 0x26fa),
        (0x26fd, 0x26fd),
        (0x2705, 0x2705),
        (0x270a, 0x270b),
        (0x2728, 0x2728),
        (0x274c, 0x274c),
        (0x274e, 0x274e),
        (0x2753, 0x2755),
        (0x2757, 0x2757),
        (0x2795, 0x2797),
        (0x27b0, 0x27b0),
        (0x27bf, 0x27bf),
        (0x2b1b, 0x2b1c),
        (0x2b50, 0x2b50),
        (0x2b55, 0x2b55),
        (0x2e80, 0x303e),
        (0x3041, 0x33ff),
        (0x3400, 0x4dbf),
        (0x4e00, 0xa4cf),
        (0xa960, 0xa97c),
        (0xac00, 0xd7a3),
        (0xf900, 0xfaff),
        (0xfe10, 0xfe19),
        (0xfe30, 0xfe6b),
        (0xff01, 0xff60),
        (0xffe0, 0xffe6),
        (0x1f004, 0x1f004),
        (0x1f0cf, 0x1f0cf),
        (0x1f18e, 0x1f18e),
        (0x1f191, 0x1f19a),
        (0x1f200, 0x1f320),
        (0x1f32d, 0x1f335),
        (0x1f337, 0x1f37c),
        (0x1f37e, 0x1f393),
        (0x1f3a0, 0x1f3ca),
        (0x1f3cf, 0x1f3d3),
        (0x1f3e0, 0x1f3f0),
        (0x1f3f4, 0x1f3f4),
        (0x1f3f8, 0x1f43e),
        (0x1f440, 0x1f440),
        (0x1f442, 0x1f4fc),
        (0x1f4ff, 0x1f53d),
        (0x1f54b, 0x1f54e),
        (0x1f550, 0x1f567),
        (0x1f57a, 0x1f57a),
        (0x1f595, 0x1f596),
        (0x1f5a4, 0x1f5a4),
        (0x1f5fb, 0x1f64f),
        (0x1f680, 0x1f6c5),
        (0x1f6cc, 0x1f6cc),
        (0x1f6d0, 0x1f6d2),
        (0x1f6d5, 0x1f6d7),
        (0x1f6dc, 0x1f6df),
        (0x1f6eb, 0x1f6ec),
        (0x1f6f4, 0x1f6fc),
        (0x1f7e0, 0x1f7eb),
        (0x1f90c, 0x1f93a),
        (0x1f93c, 0x1f945),
        (0x1f947, 0x1f9ff),
        (0x1fa70, 0x1faff),
        (0x20000, 0x3fffd),
    ];
    let code = c as u32;
    let inside = |ranges: &[(u32, u32)]| {
        ranges
            .binary_search_by(|&(first, last)| {
                if last < code {
                    std::cmp::Ordering::Less
                } else if first > code {
                    std::cmp::Ordering::Greater
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .is_ok()
    };
    if inside(NONE) {
        0
    } else if inside(TWO) {
        2
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aligns_columns() {
        assert_eq!(
            align("A\tB\nlonger than ten\tx\n", 10, 3),
            "A                 B\nlonger than ten   x\n"
        );
        // A line without the column begins a new one.
        assert_eq!(align("aaaaaaaaaaaa\tb\nc\nd\te\n", 0, 1), "aaaaaaaaaaaa b\nc\nd e\n");
        assert_eq!(align("名\tb\nabc\td\n", 0, 1), "名  b\nabc d\n");
        assert_eq!(align("a\t\tb\n", 4, 1), "a       b\n");
    }
}
