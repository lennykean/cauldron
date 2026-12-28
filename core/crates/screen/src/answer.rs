//! Tells what a terminal says by itself from what somebody types.

use crate::scanner::{Piece, Scanner};

/// Whether this comes from a terminal and not from a person: it answers a question of the program, or
/// has lost the focus. If several terminals show the same program, only one of them may do that.
pub fn is_answer(input: &[u8]) -> bool {
    let mut rest = str::from_utf8(input).unwrap_or_default();
    let mut scanner = Scanner::default();
    let mut count = 0;
    while !rest.is_empty() {
        let (piece, after) = scanner.next(rest);
        let Some(Piece::Sequence(sequence)) = piece else { return false };
        if !is_from_terminal(&sequence) {
            return false;
        }
        count += 1;
        rest = after;
    }
    count > 0
}

fn is_from_terminal(sequence: &str) -> bool {
    match sequence.as_bytes()[1..] {
        // Colors, the clipboard, the version, pictures. There are no keys for these.
        [b']' | b'P' | b'_' | b'^' | b'X', ..] => true,
        [b'[', ref parameters @ .., last] => match last {
            // What it can do, whether it is well, how large it is.
            b'c' | b'n' | b't' => true,
            // Where the cursor is. F3 looks the same, but only together with other keys.
            b'R' => parameters.contains(&b';'),
            // Whether something is switched on.
            b'y' => parameters.contains(&b'$'),
            b'u' => parameters.starts_with(b"?"),
            b'm' => parameters.starts_with(b">"),
            // The focus is somewhere else now.
            b'O' => parameters.is_empty(),
            _ => false,
        },
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_answers() {
        for answer in [
            "\x1b[?1;2c",
            "\x1b[>0;276;0c",
            "\x1b[0n",
            "\x1b[12;40R",
            "\x1b[?12;40R",
            "\x1b[?2026;2$y",
            "\x1b[?0u",
            "\x1b[>4;2m",
            "\x1b[8;24;80t",
            "\x1b[O",
            "\x1b]11;rgb:1919/1a1a/1b1b\x1b\\",
            "\x1b]52;c;aGk=\x07",
            "\x1bP>|xterm.js(6.1.0)\x1b\\",
            "\x1b_Gi=1;OK\x1b\\",
            "\x1b]10;rgb:cccc/cccc/cccc\x07\x1b[?1;2c",
        ] {
            assert!(is_answer(answer.as_bytes()), "{answer:?}");
        }
    }

    #[test]
    fn knows_keys() {
        for keys in [
            "",
            "a",
            "\r",
            "\x1b",
            "\x1b[A",
            "\x1bOR",
            "\x1b[13~",
            "\x1b[13;2u",
            "\x1b[97;5u",
            "\x1b[I",
            "\x1b[<35;10;5M",
            "\x1b[200~pasted\x1b[201~",
            "\x1b]",
            "\x1b[?1;2cls\r",
            "ls\x1b[?1;2c",
            "\x1b[?1;",
            "\x1b\x1b[A",
            "é",
        ] {
            assert!(!is_answer(keys.as_bytes()), "{keys:?}");
        }
        assert!(!is_answer(b"\xff"));
    }
}
