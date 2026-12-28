//! Sizes and durations for people, as the package `docker/go-units` writes and reads them.

use super::print::float;

/// With steps of 1000: `7.8MB`.
pub fn human_size(bytes: f64) -> String {
    human_size_with(bytes, 4)
}

pub fn human_size_with(bytes: f64, digits: usize) -> String {
    size(bytes, 1000.0, &["B", "kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"], digits)
}

/// As BuildKit writes sizes: `71B` and `1.20MB`.
pub fn two_digits(bytes: u64) -> String {
    const UNITS: [&str; 7] = ["B", "kB", "MB", "GB", "TB", "PB", "EB"];
    let power = (1..UNITS.len()).take_while(|&at| bytes >= 1000u64.pow(at as u32)).count();
    if power == 0 {
        return format!("{bytes}B");
    }
    format!("{:.2}{}", bytes as f64 / 1000f64.powi(power as i32), UNITS[power])
}

/// With steps of 1024: `7.5MiB`.
pub fn binary_size(bytes: f64) -> String {
    size(bytes, 1024.0, &["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"], 4)
}

fn size(mut value: f64, base: f64, units: &[&str], digits: usize) -> String {
    let mut unit = 0;
    while value >= base && unit + 1 < units.len() {
        value /= base;
        unit += 1;
    }
    float(value, 'g', Some(digits)) + units[unit]
}

/// `About a minute`, `3 hours`
pub fn human_duration(seconds: i64) -> String {
    let (minutes, hours) = (seconds / 60, (seconds + 1800) / 3600);
    match seconds {
        ..1 => "Less than a second".into(),
        1 => "1 second".into(),
        2..60 => format!("{seconds} seconds"),
        60..120 => "About a minute".into(),
        120..3600 => format!("{minutes} minutes"),
        _ if hours == 1 => "About an hour".into(),
        _ if hours < 48 => format!("{hours} hours"),
        _ if hours < 24 * 7 * 2 => format!("{} days", hours / 24),
        _ if hours < 24 * 30 * 2 => format!("{} weeks", hours / 24 / 7),
        _ if hours < 24 * 365 * 2 => format!("{} months", hours / 24 / 30),
        _ => format!("{} years", seconds / 3600 / 24 / 365),
    }
}

/// `64m` or `1.5 GiB` with steps of 1024.
pub fn parse_memory(text: &str) -> Result<i64, String> {
    parse_size(text, 1024.0)
}

fn parse_size(text: &str, base: f64) -> Result<i64, String> {
    let invalid = || format!("invalid size: '{text}'");
    let at =
        text.rfind(|c: char| c.is_ascii_digit() || c == '.' || c == ' ').ok_or_else(invalid)?;
    let suffix = &text[at + 1..];
    let number = if text.as_bytes()[at] == b' ' { &text[..at] } else { &text[..at + 1] };
    let value = parse_float(number)?;
    if value < 0.0 {
        return Err(invalid());
    }
    let lower = suffix.to_lowercase();
    let bad = || format!("invalid suffix: '{lower}'");
    if suffix.len() > 3 {
        return Err(format!("invalid suffix: '{suffix}'"));
    }
    let power = match lower.as_bytes() {
        [] | [b'b'] => 0,
        [unit] | [unit, b'b'] | [unit, b'i', b'b'] => {
            1 + "kmgtp".find(*unit as char).ok_or_else(bad)? as i32
        }
        _ => return Err(bad()),
    };
    Ok((value * base.powi(power)) as i64)
}

/// `strconv.ParseFloat`
pub fn parse_float(text: &str) -> Result<f64, String> {
    let plain = text.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b));
    match text.parse() {
        Ok(value) if plain => Ok(value),
        _ => Err(format!(
            "strconv.ParseFloat: parsing {}: invalid syntax",
            super::print::quote(text)
        )),
    }
}

/// `strconv.ParseInt` with a base of 10, or 0 for what the prefix says.
pub fn parse_int(text: &str, base: u32) -> Result<i64, String> {
    parse_int_as(text, base, 64, "ParseInt")
}

pub fn parse_int_as(text: &str, base: u32, bits: u32, function: &str) -> Result<i64, String> {
    let fail = |problem| {
        Err(format!("strconv.{function}: parsing {}: {problem}", super::print::quote(text)))
    };
    let (sign, digits) = match text.strip_prefix(['+', '-']) {
        Some(digits) => (&text[..1], digits),
        None => ("", text),
    };
    let lower = digits.to_ascii_lowercase();
    let (radix, digits) = match (base, lower.as_bytes()) {
        (0, [b'0', b'x', ..]) => (16, lower[2..].replace('_', "")),
        (0, [b'0', b'b', ..]) => (2, lower[2..].replace('_', "")),
        (0, [b'0', b'o', ..]) => (8, lower[2..].replace('_', "")),
        (0, [b'0', _, ..]) => (8, lower[1..].replace('_', "")),
        (0, _) => (10, lower.replace('_', "")),
        _ => (base, lower.clone()),
    };
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return fail("invalid syntax");
    }
    let Ok(value) = i128::from_str_radix(&format!("{sign}{digits}"), radix) else {
        return fail("value out of range");
    };
    let limit = 1i128 << (bits - 1);
    if value < -limit || value >= limit {
        return fail("value out of range");
    }
    Ok(value as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_sizes() {
        assert_eq!(human_size(7_797_760.0), "7.798MB");
        assert_eq!(human_size(0.0), "0B");
        assert_eq!(human_size(999.0), "999B");
        assert_eq!(human_size(1000.0), "1kB");
        assert_eq!(binary_size(536_870_912.0), "512MiB");
        assert_eq!(human_size_with(7_797_760.0, 3), "7.8MB");
    }

    #[test]
    fn reads_sizes() {
        assert_eq!(parse_memory("64m"), Ok(64 << 20));
        assert_eq!(parse_memory("1.5GiB"), Ok(3 << 29));
        assert_eq!(parse_memory("10"), Ok(10));
        assert_eq!(parse_memory("x"), Err("invalid size: 'x'".into()));
        assert_eq!(parse_memory("5q"), Err("invalid suffix: 'q'".into()));
        assert_eq!(parse_memory(""), Err("invalid size: ''".into()));
    }

    #[test]
    fn writes_durations() {
        for (seconds, text) in [
            (0, "Less than a second"),
            (59, "59 seconds"),
            (61, "About a minute"),
            (3599, "59 minutes"),
            (3600, "About an hour"),
            (5400, "2 hours"),
            (172_800, "2 days"),
            (1_209_600, "2 weeks"),
        ] {
            assert_eq!(human_duration(seconds), text);
        }
    }
}
