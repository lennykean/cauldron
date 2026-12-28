//! How Go reads and writes text, as far as it can be seen in images and messages.

/// In quotes, with escapes, as `%q` does it: `"a\tb"`.
pub fn quote(text: &str) -> String {
    let mut quoted = String::with_capacity(text.len() + 2);
    quoted.push('"');
    for c in text.chars() {
        escape(c, '"', &mut quoted);
    }
    quoted.push('"');
    quoted
}

/// A list of texts as `%q` writes it: `["sh" "-c" "echo hi"]`.
pub fn quote_all(list: &[String]) -> String {
    let quoted: Vec<String> = list.iter().map(|text| quote(text)).collect();
    format!("[{}]", quoted.join(" "))
}

/// A number as `%q` writes it, which takes it for a character: `'\x03'`.
pub fn quote_number(number: i64) -> String {
    let c = u32::try_from(number).ok().and_then(char::from_u32).unwrap_or('\u{fffd}');
    let mut quoted = String::from("'");
    escape(c, '\'', &mut quoted);
    quoted.push('\'');
    quoted
}

fn escape(c: char, quote: char, to: &mut String) {
    match c {
        '\\' => to.push_str("\\\\"),
        '\x07' => to.push_str("\\a"),
        '\x08' => to.push_str("\\b"),
        '\x0c' => to.push_str("\\f"),
        '\n' => to.push_str("\\n"),
        '\r' => to.push_str("\\r"),
        '\t' => to.push_str("\\t"),
        '\x0b' => to.push_str("\\v"),
        c if c == quote => to.extend(['\\', c]),
        c if is_printable(c) => to.push(c),
        c if c < ' ' || c == '\x7f' => to.push_str(&format!("\\x{:02x}", c as u32)),
        c if c <= '\u{ffff}' => to.push_str(&format!("\\u{:04x}", c as u32)),
        c => to.push_str(&format!("\\U{:08x}", c as u32)),
    }
}

/// Go also escapes characters that Unicode does not have yet.
fn is_printable(c: char) -> bool {
    let is_format = matches!(c, '\u{ad}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}')
        || matches!(c, '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}');
    let is_private = matches!(c, '\u{e000}'..='\u{f8ff}' | '\u{e0000}'..);
    c == ' ' || !(c.is_control() || c.is_whitespace() || is_format || is_private)
}

/// Reads `1`, `t`, `true`, `0`, `f` and `false`, but not every way to write them.
pub fn parse_bool(text: &str) -> Option<bool> {
    match text {
        "1" | "t" | "T" | "true" | "TRUE" | "True" => Some(true),
        "0" | "f" | "F" | "false" | "FALSE" | "False" => Some(false),
        _ => None,
    }
}

/// Reads a duration such as `1m30s`, in nanoseconds.
pub fn duration(text: &str) -> Result<i64, String> {
    let invalid = || format!("time: invalid duration {}", quote(text));
    let (negative, mut rest) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    if rest == "0" {
        return Ok(0);
    }
    if rest.is_empty() {
        return Err(invalid());
    }
    let mut total: i64 = 0;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(rest.len());
        let (number, after) = rest.split_at(end);
        let end = after.find(|c: char| c.is_ascii_digit() || c == '.').unwrap_or(after.len());
        let (unit, after) = after.split_at(end);
        let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
        if (whole.is_empty() && fraction.is_empty()) || fraction.contains('.') {
            return Err(invalid());
        }
        let unit: i64 = match unit {
            "" => return Err(format!("time: missing unit in duration {}", quote(text))),
            "ns" => 1,
            "us" | "\u{b5}s" | "\u{3bc}s" => 1_000,
            "ms" => 1_000_000,
            "s" => 1_000_000_000,
            "m" => 60_000_000_000,
            "h" => 3_600_000_000_000,
            _ => {
                let (unit, text) = (quote(unit), quote(text));
                return Err(format!("time: unknown unit {unit} in duration {text}"));
            }
        };
        let whole: i64 = if whole.is_empty() { 0 } else { whole.parse().map_err(|_| invalid())? };
        let part = format!("0.{fraction}0").parse::<f64>().map_err(|_| invalid())? * unit as f64;
        total = whole
            .checked_mul(unit)
            .and_then(|whole| whole.checked_add(part as i64))
            .and_then(|sum| sum.checked_add(total))
            .ok_or_else(invalid)?;
        rest = after;
    }
    Ok(if negative { -total } else { total })
}

/// Writes nanoseconds as `1m30s`, `1.5s` or `100ms`.
pub fn duration_text(nanoseconds: i64) -> String {
    let sign = if nanoseconds < 0 { "-" } else { "" };
    let time = nanoseconds.unsigned_abs();
    let (unit, name) = match time {
        0 => return "0s".into(),
        1..1_000 => (1, "ns"),
        1_000..1_000_000 => (1_000, "\u{b5}s"),
        1_000_000..1_000_000_000 => (1_000_000, "ms"),
        _ => {
            let minutes = time / 60_000_000_000;
            let seconds = decimal(time % 60_000_000_000, 1_000_000_000);
            return match (minutes / 60, minutes % 60) {
                (0, 0) => format!("{sign}{seconds}s"),
                (0, minutes) => format!("{sign}{minutes}m{seconds}s"),
                (hours, minutes) => format!("{sign}{hours}h{minutes}m{seconds}s"),
            };
        }
    };
    format!("{sign}{}{name}", decimal(time, unit))
}

/// `value / unit`, without zeros at the end. `unit` is a power of ten.
fn decimal(value: u64, unit: u64) -> String {
    let fraction = value % unit;
    if fraction == 0 {
        return (value / unit).to_string();
    }
    let digits = unit.ilog10() as usize;
    let fraction = format!("{fraction:0digits$}");
    format!("{}.{}", value / unit, fraction.trim_end_matches('0'))
}

/// Reads a size such as `64m` in bytes, where `k` stands for 1024.
pub fn size(text: &str) -> Option<i64> {
    let (amount, unit) =
        text.split_at(text.trim_end_matches(|c: char| c.is_ascii_alphabetic()).len());
    let unit = unit.to_ascii_lowercase();
    let power = match unit.as_str() {
        "" | "b" => 0,
        unit if matches!(&unit[1..], "" | "b" | "ib") => "kmgtp".find(&unit[..1])? as i32 + 1,
        _ => return None,
    };
    let amount: f64 = amount.strip_suffix(' ').unwrap_or(amount).parse().ok()?;
    let bytes = amount * 1024f64.powi(power);
    (bytes >= 0.0 && bytes < i64::MAX as f64).then_some(bytes as i64)
}

/// The shortest way to write a path: without `//`, `/./` and `a/..`, and `.` if nothing is left.
pub fn clean(path: &str) -> String {
    let is_absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => drop(parts.pop()),
            ".." if is_absolute => {}
            part => parts.push(part),
        }
    }
    let joined = parts.join("/");
    match (is_absolute, joined.is_empty()) {
        (true, _) => format!("/{joined}"),
        (false, true) => ".".into(),
        (false, false) => joined,
    }
}

/// Both paths together, in their shortest form. Empty ones do not count.
pub fn join(first: &str, second: &str) -> String {
    match (first.is_empty(), second.is_empty()) {
        (true, true) => String::new(),
        (true, false) => clean(second),
        (false, true) => clean(first),
        (false, false) => clean(&format!("{first}/{second}")),
    }
}

/// The last part of a path. `/` for the root, and `.` for nothing.
pub fn base(path: &str) -> &str {
    if path.is_empty() {
        return ".";
    }
    match path.trim_end_matches('/') {
        "" => "/",
        path => path.rsplit('/').next().unwrap_or(path),
    }
}

/// The fields of one line with commas. Quotes can be around a whole field, and `""` in it stands
/// for one of them.
pub fn fields(line: &str) -> Result<Vec<String>, String> {
    let mut fields = Vec::new();
    let mut rest = line;
    loop {
        let Some(mut quoted) = rest.strip_prefix('"') else {
            let (field, after) = match rest.split_once(',') {
                Some((field, after)) => (field, Some(after)),
                None => (rest, None),
            };
            if field.contains('"') {
                return Err("bare \" in non-quoted-field".into());
            }
            fields.push(field.into());
            match after {
                Some(after) => rest = after,
                None => return Ok(fields),
            }
            continue;
        };
        let mut field = String::new();
        loop {
            let (part, after) =
                quoted.split_once('"').ok_or("extraneous or missing \" in quoted-field")?;
            field.push_str(part);
            match after.strip_prefix('"') {
                Some(more) => {
                    field.push('"');
                    quoted = more;
                }
                None => {
                    quoted = after;
                    break;
                }
            }
        }
        fields.push(field);
        match quoted.strip_prefix(',') {
            Some(after) => rest = after,
            None if quoted.is_empty() => return Ok(fields),
            None => return Err("extraneous or missing \" in quoted-field".into()),
        }
    }
}

/// The option that somebody probably meant who has written `text`, if it is close enough.
pub fn suggest<'a>(
    text: &str,
    options: impl IntoIterator<Item = &'a str>,
    same_case: bool,
) -> Option<String> {
    let lower = |text: &str| if same_case { text.to_owned() } else { text.to_lowercase() };
    let wanted = lower(text);
    let characters: Vec<char> = wanted.chars().collect();
    let sorted = |mut characters: Vec<char>| {
        characters.sort_unstable();
        characters
    };
    let mut best = None;
    let mut distance = (MOST_CHANGES + 1, false);
    for option in options {
        let option = lower(option);
        if option == wanted {
            // Then the mistake is something else.
            return None;
        }
        let others: Vec<char> = option.chars().collect();
        let Some(changes) = changes(&characters, &others, distance.0.min(MOST_CHANGES)) else {
            continue;
        };
        // If several are as close, somebody has rather swapped two letters. BuildKit takes any.
        let changes = (changes, sorted(characters.clone()) != sorted(others));
        if changes < distance {
            distance = changes;
            best = Some(option);
        }
    }
    let is_upper = !same_case && text == text.to_uppercase() && text != text.to_lowercase();
    best.map(|best| if is_upper { best.to_uppercase() } else { best })
}

/// Adds a suggestion to a message.
pub fn with_suggestion(message: String, suggestion: Option<String>) -> String {
    match suggestion {
        Some(suggestion) => format!("{message} (did you mean {suggestion}?)"),
        None => message,
    }
}

/// More than that is no typo.
const MOST_CHANGES: usize = 2;

/// How many characters somebody has to insert, remove or replace to get from one text to the other.
/// `None` if that is more than `most`. Then it is found out quickly, however long the texts are.
fn changes(from: &[char], to: &[char], most: usize) -> Option<usize> {
    let same = from.iter().zip(to).take_while(|(a, b)| a == b).count();
    match (&from[same..], &to[same..]) {
        ([], rest) | (rest, []) => Some(rest.len()).filter(|changes| *changes <= most),
        (from, to) => {
            let most = most.checked_sub(1)?;
            let replaced = changes(&from[1..], &to[1..], most);
            let others = [changes(from, &to[1..], most), changes(&from[1..], to, most)];
            others.into_iter().chain([replaced]).flatten().min().map(|changes| changes + 1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_like_go() {
        for (text, quoted) in [
            ("a b", r#""a b""#),
            ("say \"hi\"\n\t\\", r#""say \"hi\"\n\t\\""#),
            ("\x07\x08\x0c\x0b\r\x00\x1b\x7f", r#""\a\b\f\v\r\x00\x1b\x7f""#),
            ("한국어 é e\u{301} 🚀", "\"한국어 é e\u{301} 🚀\""),
            ("\u{a0}\u{200b}\u{e000}\u{f0000}", r#""\u00a0\u200b\ue000\U000f0000""#),
            ("it's", "\"it's\""),
        ] {
            assert_eq!(quote(text), quoted);
        }
        assert_eq!(quote_all(&["sh".into(), "-c".into(), "a b".into()]), r#"["sh" "-c" "a b"]"#);
        assert_eq!(quote_all(&[]), "[]");
        for (number, quoted) in [(0, r"'\x00'"), (3, r"'\x03'"), (39, r"'\''"), (65, "'A'")] {
            assert_eq!(quote_number(number), quoted);
        }
    }

    #[test]
    fn reads_and_writes_durations_like_go() {
        for (input, output) in [
            ("1m30s", "1m30s"),
            ("90s", "1m30s"),
            ("1h", "1h0m0s"),
            ("1.5s", "1.5s"),
            ("1500us", "1.5ms"),
            ("0", "0s"),
            ("-1.5h", "-1h30m0s"),
            (".5s", "500ms"),
            ("7ns", "7ns"),
        ] {
            assert_eq!(duration_text(duration(input).unwrap()), output);
        }
        for (text, message) in [
            ("10", "time: missing unit in duration \"10\""),
            ("1d", "time: unknown unit \"d\" in duration \"1d\""),
            ("x", "time: invalid duration \"x\""),
            ("", "time: invalid duration \"\""),
            ("1.2.3s", "time: invalid duration \"1.2.3s\""),
        ] {
            assert_eq!(duration(text).unwrap_err(), message);
        }
    }

    #[test]
    fn reads_sizes() {
        for (text, bytes) in [
            ("10", 10),
            ("1k", 1024),
            ("1kb", 1024),
            ("2KiB", 2048),
            ("1.5g", 1_610_612_736),
            ("5b", 5),
        ] {
            assert_eq!(size(text), Some(bytes), "{text}");
        }
        for bad in ["", "x", "1x", "-1m", "1kbb", "1ib", "k"] {
            assert_eq!(size(bad), None, "{bad}");
        }
    }

    #[test]
    fn cleans_paths() {
        for (path, short) in [
            ("", "."),
            (".", "."),
            ("./a//b/", "a/b"),
            ("a/../..", ".."),
            ("a/../../b", "../b"),
            ("/", "/"),
            ("/../a/./b/..", "/a"),
            ("//a", "/a"),
        ] {
            assert_eq!(clean(path), short, "{path}");
        }
        assert_eq!(join("/a", "b/../c"), "/a/c");
        assert_eq!(join("", "a"), "a");
        assert_eq!((base("/a/b/"), base("/"), base(""), base("x")), ("b", "/", ".", "x"));
    }

    #[test]
    fn splits_fields() {
        let ok = |line| fields(line).unwrap();
        assert_eq!(ok("a,b=c,"), ["a", "b=c", ""]);
        assert_eq!(ok(r#""a,b",c"#), ["a,b", "c"]);
        assert_eq!(ok(r#""say ""hi""""#), [r#"say "hi""#]);
        for bad in [r#"a"b"#, r#""a"#, r#""a"b"#] {
            assert!(fields(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn suggests_what_is_close() {
        let suggest = |text, same_case| suggest(text, ["ENV", "COPY", "RUN"], same_case);
        assert_eq!(suggest("RNU", false).as_deref(), Some("RUN"));
        assert_eq!(suggest("copi", false).as_deref(), Some("copy"));
        assert_eq!(suggest("run", false), None);
        assert_eq!(suggest("HEALTH", false), None);
        let changes = |from: &str, to: &str, most| {
            changes(&from.chars().collect::<Vec<_>>(), &to.chars().collect::<Vec<_>>(), most)
        };
        assert_eq!(changes("kitten", "sitting", 3), Some(3));
        assert_eq!(changes("kitten", "sitting", 2), None);
        assert_eq!(changes("", "abc", 3), Some(3));
        assert_eq!(changes("abcd", "acbd", 2), Some(2));
        assert_eq!(changes("ab", "ab", 0), Some(0));
    }
}
