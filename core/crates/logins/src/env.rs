//! Reads the text of a `.env` file that somebody has pasted.
//!
//! This is the common part of all dialects. A value is never changed: `$` in a password is a `$`, while
//! Compose would look for a variable there.

/// The variables in their order, and the numbers of the lines that are none.
pub fn read(text: &str) -> (Vec<(String, String)>, Vec<usize>) {
    let mut found = Vec::new();
    let mut wrong = Vec::new();
    let mut rest = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut number = 0;
    while !rest.is_empty() {
        number += 1;
        let (line, after) = rest.split_once('\n').unwrap_or((rest, ""));
        rest = after;
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((name, value)) = line.split_once('=') else {
            wrong.push(number);
            continue;
        };
        let (name, value) = (name.trim(), value.trim_start());
        let is_letter = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
        if name.is_empty() || !name.bytes().all(is_letter) || name.as_bytes()[0].is_ascii_digit() {
            wrong.push(number);
            continue;
        }
        let value = match value.chars().next() {
            // A private key can go over many lines.
            Some(quote @ ('"' | '\'')) => match quoted(value, quote, &mut rest) {
                Some((value, lines)) => {
                    number += lines;
                    value
                }
                None => value.to_owned(),
            },
            _ => without_comment(value).to_owned(),
        };
        found.push((name.to_owned(), value));
    }
    (found, wrong)
}

/// ` # like this`. Without the space, it belongs to the value.
fn without_comment(value: &str) -> &str {
    let mut before = ' ';
    for (at, letter) in value.char_indices() {
        if letter == '#' && before.is_whitespace() {
            return value[..at].trim_end();
        }
        before = letter;
    }
    value.trim_end()
}

/// The value between two quotes, and how many more lines it has taken. `rest` starts after these.
/// Nothing if there is no second quote.
fn quoted(value: &str, quote: char, rest: &mut &str) -> Option<(String, usize)> {
    let mut text = String::new();
    let mut lines = 0;
    let (mut line, mut after) = (&value[1..], *rest);
    loop {
        let mut letters = line.chars();
        while let Some(letter) = letters.next() {
            match letter {
                _ if letter == quote => {
                    *rest = after;
                    return Some((text, lines));
                }
                '\\' if quote == '"' => match letters.next() {
                    Some('n') => text.push('\n'),
                    Some('r') => text.push('\r'),
                    Some('t') => text.push('\t'),
                    Some(other @ ('"' | '\\')) => text.push(other),
                    Some(other) => text.extend(['\\', other]),
                    None => text.push('\\'),
                },
                _ => text.push(letter),
            }
        }
        if after.is_empty() {
            return None;
        }
        text.push('\n');
        lines += 1;
        (line, after) = after.split_once('\n').unwrap_or((after, ""));
        line = line.strip_suffix('\r').unwrap_or(line);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(text: &str) -> String {
        let (mut found, wrong) = read(text);
        assert_eq!((found.len(), &wrong[..]), (1, &[][..]), "{text:?}");
        found.remove(0).1
    }

    #[test]
    fn reads_what_people_paste() {
        let text =
            "\u{feff}# Keys\nA=1\r\nexport B = two \n\nC='three four' # five\nD=\nE=a#b #c\n";
        let (found, wrong) = read(text);
        let found: Vec<_> =
            found.iter().map(|(name, value)| (name.as_str(), value.as_str())).collect();
        let expected = [("A", "1"), ("B", "two"), ("C", "three four"), ("D", ""), ("E", "a#b")];
        assert_eq!((found, wrong), (expected.to_vec(), vec![]));
    }

    #[test]
    fn never_changes_a_secret() {
        assert_eq!(one("A=pa$$w${ord}`x`"), "pa$$w${ord}`x`");
        assert_eq!(one("A=postgres://ada:a=b@db/x?y=z"), "postgres://ada:a=b@db/x?y=z");
        assert_eq!(one(r#"A="say \"hi\" \$x \\ \d""#), r#"say "hi" \$x \ \d"#);
        assert_eq!(one(r"A='a\nb'"), r"a\nb");
        assert_eq!(one("A=\"it is open"), "\"it is open", "somebody has meant the quote");
    }

    #[test]
    fn a_key_can_have_many_lines() {
        let (found, wrong) = read("KEY=\"-----BEGIN\nabc\r\n-----END\"\nB=1\nwrong\n2A=1\n");
        assert_eq!(found[0].1, "-----BEGIN\nabc\n-----END");
        assert_eq!(found[1], ("B".into(), "1".into()));
        assert_eq!(wrong, [5, 6]);
        assert_eq!(one("KEY=\"-----BEGIN\\nabc\\n-----END\""), "-----BEGIN\nabc\n-----END");
    }
}
