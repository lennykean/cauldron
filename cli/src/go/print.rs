//! Values as text, as Go's package `fmt` prints them.

use super::value::Value;
use std::fmt::Write;

/// `%q`
pub fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            _ => escape(&mut out, c),
        }
    }
    out.push('"');
    out
}

/// `%q` of a single character.
pub fn quote_char(c: char) -> String {
    let mut out = String::from("'");
    match c {
        '\'' => out.push_str("\\'"),
        _ => escape(&mut out, c),
    }
    out.push('\'');
    out
}

fn escape(out: &mut String, c: char) {
    let _ = match c {
        '\\' => out.write_str("\\\\"),
        '\u{7}' => out.write_str("\\a"),
        '\u{8}' => out.write_str("\\b"),
        '\u{c}' => out.write_str("\\f"),
        '\n' => out.write_str("\\n"),
        '\r' => out.write_str("\\r"),
        '\t' => out.write_str("\\t"),
        '\u{b}' => out.write_str("\\v"),
        c if (c as u32) < 0x20 || c as u32 == 0x7f => write!(out, "\\x{:02x}", c as u32),
        c if is_printable(c) => out.write_char(c),
        c if (c as u32) < 0x10000 => write!(out, "\\u{:04x}", c as u32),
        c => write!(out, "\\U{:08x}", c as u32),
    };
}

/// Good enough for names and messages: controls, spaces other than the normal one, and the
/// characters without a shape are not printable.
fn is_printable(c: char) -> bool {
    let code = c as u32;
    !(c.is_control()
        || (c.is_whitespace() && c != ' ')
        || (0xe000..=0xf8ff).contains(&code)
        || (0x200b..=0x200f).contains(&code)
        || (0x2028..=0x202e).contains(&code)
        || (0x2060..=0x206f).contains(&code)
        || matches!(code, 0xad | 0xfeff | 0xfff0..=0xfffb | 0xfffe | 0xffff)
        || code >= 0xe0000)
}

/// Without a precision, as many digits as are needed to read the same number again.
pub fn float(value: f64, verb: char, precision: Option<usize>) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { "+Inf" } else { "-Inf" }.into();
    }
    match verb {
        'f' | 'F' => match precision {
            Some(precision) => format!("{value:.precision$}"),
            None => format!("{value}"),
        },
        'e' | 'E' => {
            let text = match precision {
                Some(precision) => format!("{value:.precision$e}"),
                None => format!("{value:e}"),
            };
            let text = exponent(&text);
            if verb == 'E' { text.to_uppercase() } else { text }
        }
        _ => general(value, precision),
    }
}

/// `1.5e7` becomes `1.5e+07`.
fn exponent(text: &str) -> String {
    let (digits, power) = text.split_once('e').unwrap_or((text, "0"));
    let (sign, power) = match power.strip_prefix('-') {
        Some(power) => ('-', power),
        None => ('+', power),
    };
    format!("{digits}e{sign}{power:0>2}")
}

/// `%g`: with an exponent if the number is very small or large.
fn general(value: f64, precision: Option<usize>) -> String {
    let scientific = match precision {
        Some(precision) => format!("{value:.*e}", precision.max(1) - 1),
        None => format!("{value:e}"),
    };
    let (digits, power) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let power: i32 = power.parse().unwrap_or(0);
    let digits = if digits.contains('.') {
        digits.trim_end_matches('0').trim_end_matches('.')
    } else {
        digits
    };
    if power < -4 || power >= precision.map_or(6, |precision| precision.max(1) as i32) {
        return exponent(&format!("{digits}e{power}"));
    }
    match precision {
        None => format!("{value}"),
        Some(precision) => {
            let decimals = (precision.max(1) as i32 - 1 - power).max(0) as usize;
            let text = format!("{value:.decimals$}");
            if text.contains('.') {
                text.trim_end_matches('0').trim_end_matches('.').into()
            } else {
                text
            }
        }
    }
}

pub fn json_float(value: f64) -> String {
    let size = value.abs();
    if size != 0.0 && !(1e-6..1e21).contains(&size) {
        let text = format!("{value:e}");
        return match text.split_once('e') {
            Some((digits, power)) if !power.starts_with('-') => format!("{digits}e+{power}"),
            _ => text,
        };
    }
    format!("{value}")
}

#[derive(Default, Clone, Copy)]
struct Flags {
    minus: bool,
    plus: bool,
    sharp: bool,
    space: bool,
    zero: bool,
    width: Option<usize>,
    precision: Option<usize>,
}

/// `fmt.Sprintf`
pub fn printf(format: &str, args: &[Value]) -> String {
    let mut out = String::new();
    let mut rest = format.chars().peekable();
    let mut next = 0;
    while let Some(c) = rest.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        let mut flags = Flags::default();
        while let Some(&c) = rest.peek() {
            match c {
                '-' => flags.minus = true,
                '+' => flags.plus = true,
                '#' => flags.sharp = true,
                ' ' => flags.space = true,
                '0' => flags.zero = true,
                _ => break,
            }
            rest.next();
        }
        let mut number = |rest: &mut std::iter::Peekable<std::str::Chars>, next: &mut usize| {
            if rest.next_if_eq(&'*').is_some() {
                *next += 1;
                return match args.get(*next - 1) {
                    Some(Value::Int(number)) => {
                        if *number < 0 {
                            flags.minus = true;
                        }
                        Some(number.unsigned_abs() as usize)
                    }
                    _ => None,
                };
            }
            let mut number = None;
            while let Some(digit) = rest.peek().and_then(|c| c.to_digit(10)) {
                number = Some(number.unwrap_or(0) * 10 + digit as usize);
                rest.next();
            }
            number
        };
        let width = number(&mut rest, &mut next);
        let precision = rest.next_if_eq(&'.').map(|_| number(&mut rest, &mut next).unwrap_or(0));
        (flags.width, flags.precision) = (width, precision);
        let Some(verb) = rest.next() else {
            out.push_str("%!(NOVERB)");
            break;
        };
        if verb == '%' {
            out.push('%');
            continue;
        }
        match args.get(next) {
            Some(value) => print_verb(&mut out, verb, value, flags),
            None => {
                let _ = write!(out, "%!{verb}(MISSING)");
            }
        }
        next += 1;
    }
    if next < args.len() {
        out.push_str("%!(EXTRA ");
        for (index, value) in args[next..].iter().enumerate() {
            let comma = if index > 0 { ", " } else { "" };
            let _ = match value {
                Value::Missing | Value::Nil => write!(out, "{comma}<nil>"),
                value => write!(out, "{comma}{}={}", value.type_name(), value.print()),
            };
        }
        out.push(')');
    }
    out
}

fn print_verb(out: &mut String, verb: char, value: &Value, flags: Flags) {
    if verb == 'T' {
        return pad(out, &value.type_name(), flags, false);
    }
    if verb == 'v' && matches!(value, Value::Map(_) | Value::List(_) | Value::Object(_)) {
        let mut text = String::new();
        value.print_to(&mut text, flags.plus);
        return out.push_str(&text);
    }
    let nested = |out: &mut String, value: &Value| print_verb(out, verb, value, flags);
    match value {
        Value::Missing | Value::Nil => {
            if verb == 'v' {
                return pad(out, "<nil>", flags, false);
            }
            let _ = write!(out, "%!{verb}(<nil>)");
        }
        Value::List(list) => {
            out.push('[');
            for (index, item) in list.items.iter().enumerate() {
                if index > 0 {
                    out.push(' ');
                }
                nested(out, item);
            }
            out.push(']');
        }
        Value::Map(map) => {
            out.push_str("map[");
            for (index, (name, item)) in map.entries.iter().enumerate() {
                if index > 0 {
                    out.push(' ');
                }
                nested(out, &Value::Text(name.clone()));
                out.push(':');
                nested(out, item);
            }
            out.push(']');
        }
        Value::Object(object) if object.shown.is_some() => {
            let text = object.shown.as_deref().unwrap_or_default();
            print_text(out, verb, value, text, flags);
        }
        Value::Object(object) => {
            object.print_fields(out, |out, field| nested(out, &field.value));
        }
        Value::Text(text) | Value::Number(text) => print_text(out, verb, value, text, flags),
        Value::Bool(value) if matches!(verb, 'v' | 't') => {
            pad(out, if *value { "true" } else { "false" }, flags, false);
        }
        Value::Duration(_) if matches!(verb, 'v' | 's') => {
            pad(out, &value.print(), flags, false);
        }
        Value::Int(number) | Value::Duration(number) => print_int(out, verb, *number, flags),
        Value::Float(number) if matches!(verb, 'v' | 'g' | 'G' | 'e' | 'E' | 'f' | 'F') => {
            let precision = flags.precision.or(match verb {
                'e' | 'E' | 'f' | 'F' => Some(6),
                _ => None,
            });
            let text = float(*number, if verb == 'v' { 'g' } else { verb }, precision);
            pad(out, &signed(text, flags), flags, true);
        }
        Value::Bool(_) | Value::Float(_) => bad_verb(out, verb, value),
    }
}

fn bad_verb(out: &mut String, verb: char, value: &Value) {
    let _ = write!(out, "%!{verb}({}={})", value.type_name(), value.print());
}

fn print_text(out: &mut String, verb: char, value: &Value, text: &str, flags: Flags) {
    let short: String = match flags.precision {
        Some(length) if verb != 'x' && verb != 'X' => text.chars().take(length).collect(),
        _ => text.into(),
    };
    match verb {
        's' | 'v' if flags.sharp && verb == 'v' => pad(out, &quote(&short), flags, false),
        's' | 'v' => pad(out, &short, flags, false),
        'q' => pad(out, &quote(&short), flags, false),
        'x' | 'X' => {
            let hex: String = text.bytes().map(|byte| format!("{byte:02x}")).collect();
            pad(out, &if verb == 'X' { hex.to_uppercase() } else { hex }, flags, false);
        }
        _ => bad_verb(out, verb, value),
    }
}

fn print_int(out: &mut String, verb: char, number: i64, flags: Flags) {
    let size = number.unsigned_abs();
    let digits = match verb {
        'd' | 'v' => format!("{size}"),
        'x' => format!("{}{size:x}", if flags.sharp { "0x" } else { "" }),
        'X' => format!("{}{size:X}", if flags.sharp { "0X" } else { "" }),
        'o' => format!("{size:o}"),
        'b' => format!("{size:b}"),
        'c' => return pad(out, &character(number).to_string(), flags, false),
        'q' => return pad(out, &quote_char(character(number)), flags, false),
        'U' => return pad(out, &format!("U+{size:04X}"), flags, false),
        _ => return bad_verb(out, verb, &Value::Int(number)),
    };
    let digits = format!("{digits:0>width$}", width = flags.precision.unwrap_or(0));
    let text = if number < 0 { format!("-{digits}") } else { digits };
    pad(out, &signed(text, flags), flags, flags.precision.is_none());
}

fn character(number: i64) -> char {
    u32::try_from(number).ok().and_then(char::from_u32).unwrap_or('\u{fffd}')
}

fn signed(text: String, flags: Flags) -> String {
    match text.as_bytes()[0] {
        b'-' | b'+' => text,
        _ if flags.plus => format!("+{text}"),
        _ if flags.space => format!(" {text}"),
        _ => text,
    }
}

fn pad(out: &mut String, text: &str, flags: Flags, number: bool) {
    let missing = flags.width.unwrap_or(0).saturating_sub(text.chars().count());
    if flags.minus {
        out.push_str(text);
        out.extend(std::iter::repeat_n(' ', missing));
    } else if flags.zero && number {
        let (sign, digits) = match text.as_bytes().first() {
            Some(b'-' | b'+' | b' ') => text.split_at(1),
            _ => ("", text),
        };
        out.push_str(sign);
        out.extend(std::iter::repeat_n('0', missing));
        out.push_str(digits);
    } else {
        out.extend(std::iter::repeat_n(if flags.zero { '0' } else { ' ' }, missing));
        out.push_str(text);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prints_floats_as_go_does() {
        // Compared with the output of Go's strconv.
        for (value, text) in [
            (1_000_000.0, "1e+06"),
            (123_456_789.0, "1.23456789e+08"),
            (100_000.0, "100000"),
            (0.0001, "0.0001"),
            (0.00001, "1e-05"),
            (1.5, "1.5"),
            (0.0, "0"),
        ] {
            assert_eq!(float(value, 'g', None), text);
        }
        assert_eq!(float(1234.5678, 'g', Some(4)), "1235");
        assert_eq!(float(12.0, 'g', Some(4)), "12");
        assert_eq!(float(1.0, 'e', Some(2)), "1.00e+00");
    }

    #[test]
    fn follows_the_format() {
        let args = [Value::from("web"), Value::Int(7), Value::Float(2.5)];
        assert_eq!(printf("%-5s|%03d|%.2f|%%", &args), "web  |007|2.50|%");
        assert_eq!(printf("%d", &args[..1]), "%!d(string=web)");
        assert_eq!(printf("%s", &[]), "%!s(MISSING)");
        assert_eq!(printf("x", &args[..1]), "x%!(EXTRA string=web)");
        assert_eq!(
            printf("%q %v", &[vec![Value::from("a b")].into(), true.into()]),
            "[\"a b\"] true"
        );
    }
}
