//! Times from `--since` and `--until`: a time such as `2026-12-23T21:43:35Z`, a duration such as
//! `10m`, which means so long ago, or seconds since 1970.

use crate::go::print::quote;
use crate::go::time::{Time, parse_duration};
use crate::sys;

/// As the engine wants it. Nothing stays nothing.
pub fn timestamp(text: &str) -> Result<String, String> {
    if text.is_empty() {
        return Ok(String::new());
    }
    if text != "0"
        && let Ok(duration) = parse_duration(text)
    {
        let now = Time::now();
        let total = i128::from(now.seconds) * 1_000_000_000 + i128::from(now.nanoseconds);
        return Ok(((total - i128::from(duration)).div_euclid(1_000_000_000)).to_string());
    }
    if let Some(time) = complete(text).and_then(|text| Time::parse(&text)) {
        return Ok(format!("{}.{:09}", time.seconds, time.nanoseconds));
    }
    let is_number = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let (seconds, fraction) = text.split_once('.').unwrap_or((text, "0"));
    if is_number(seconds) && is_number(fraction) {
        return Ok(text.into());
    }
    Err(format!("failed to parse value as time or duration: {}", quote(text)))
}

/// Adds what is missing in a time: the clock, and the zone of the user.
fn complete(text: &str) -> Option<String> {
    let has_zone = text.contains(['z', 'Z', '+']) || text.matches('-').count() == 3;
    let (date, rest) = text.split_once('T').unwrap_or((text, ""));
    let (date, rest, zone) = if !has_zone {
        (date, rest, String::new())
    } else if rest.is_empty() {
        // A date with a zone, `2026-12-23Z` or `2026-12-23+01:00`.
        let at = 10.min(text.len());
        (text.get(..at)?, "", text.get(at..)?.to_owned())
    } else {
        let at = rest.find(['z', 'Z', '+', '-'])?;
        (date, &rest[..at], rest[at..].to_uppercase())
    };
    let clock = match rest.matches(':').count() {
        0 if rest.is_empty() => "00:00:00".into(),
        0 => format!("{rest}:00:00"),
        1 => format!("{rest}:00"),
        _ => rest.to_owned(),
    };
    let zone = if zone.is_empty() {
        let (seconds, _) = sys::time_zone(Time::now().seconds);
        let minutes = seconds.unsigned_abs() / 60;
        let sign = if seconds < 0 { '-' } else { '+' };
        format!("{sign}{:02}:{:02}", minutes / 60, minutes % 60)
    } else {
        zone
    };
    Some(format!("{date}T{clock}{zone}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_times() {
        for (text, expected) in [
            ("2026-12-23T21:43:35Z", "1798062215.000000000"),
            ("2026-12-23T21:43:35.5Z", "1798062215.500000000"),
            ("2026-12-23T22:43:35+01:00", "1798062215.000000000"),
            ("2026-12-23T21:43Z", "1798062180.000000000"),
            ("2026-12-23Z", "1797984000.000000000"),
            ("1798062215", "1798062215"),
            ("1798062215.123", "1798062215.123"),
            ("0", "0"),
            ("", ""),
        ] {
            assert_eq!(timestamp(text).as_deref(), Ok(expected), "{text}");
        }
        assert!(timestamp("10m").unwrap().parse::<i64>().unwrap() < Time::now().seconds - 598);
        assert!(timestamp("nope").is_err());
    }
}
