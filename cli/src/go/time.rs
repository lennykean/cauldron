//! Points in time and durations, as Go's package `time` writes and reads them.

use super::print::quote;
use crate::sys;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const SECOND: i64 = 1_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Time {
    /// Since 1970, in UTC.
    pub seconds: i64,
    pub nanoseconds: u32,
}

/// A point in time in some time zone.
pub struct Local {
    pub year: i64,
    pub month: u32,
    pub day: u32,
    pub hour: u32,
    pub minute: u32,
    pub second: u32,
    pub nanoseconds: u32,
    /// In seconds.
    pub offset: i32,
    pub zone: String,
}

impl Time {
    /// What Go has for a time that is not set: the beginning of year 1.
    pub const ZERO: Time = Time { seconds: -62_135_596_800, nanoseconds: 0 };

    pub fn now() -> Time {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO);
        Time { seconds: now.as_secs() as i64, nanoseconds: now.subsec_nanos() }
    }

    pub fn from_seconds(seconds: i64) -> Time {
        Time { seconds, nanoseconds: 0 }
    }

    pub fn from_nanoseconds(total: i64) -> Time {
        let nanoseconds = total.rem_euclid(SECOND) as u32;
        Time { seconds: total.div_euclid(SECOND), nanoseconds }
    }

    /// In whole seconds. Never negative.
    pub fn seconds_until(self, later: Time) -> i64 {
        let borrow = i64::from(later.nanoseconds < self.nanoseconds);
        (later.seconds - self.seconds - borrow).max(0)
    }

    /// `2026-12-23T21:43:35.52Z` or `2026-12-23T22:43:35.52+01:00`
    pub fn parse(text: &str) -> Option<Time> {
        Time::parse_with_offset(text).map(|(time, _)| time)
    }

    /// The same, and how far the clock is ahead of UTC there, in seconds.
    fn parse_with_offset(text: &str) -> Option<(Time, i64)> {
        let bytes = text.as_bytes();
        let number = |from: usize, to: usize| -> Option<i64> {
            let digits = text.get(from..to)?;
            digits.bytes().all(|b| b.is_ascii_digit()).then(|| digits.parse().ok()).flatten()
        };
        let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
        if bytes.len() < 20 || separators.iter().any(|&(at, separator)| bytes[at] != separator) {
            return None;
        }
        let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
        let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
        let rest = &text[19..];
        let (nanoseconds, zone) = match rest.strip_prefix('.') {
            Some(rest) => {
                let length = rest.bytes().take_while(u8::is_ascii_digit).count();
                let digits: String = rest[..length].chars().take(9).collect();
                (format!("{digits:0<9}").parse().ok()?, &rest[length..])
            }
            None => (0, rest),
        };
        let offset = match zone.as_bytes() {
            b"Z" => 0,
            [sign @ (b'+' | b'-'), h1, h2, b':', m1, m2] => {
                let digit = |b: &u8| (*b as char).to_digit(10).map(i64::from);
                let minutes = (digit(h1)? * 10 + digit(h2)?) * 60 + digit(m1)? * 10 + digit(m2)?;
                if *sign == b'-' { -minutes * 60 } else { minutes * 60 }
            }
            _ => return None,
        };
        let valid = (1..=12).contains(&month)
            && (1..=days_in_month(year, month)).contains(&day)
            && hour < 24
            && minute < 60
            && second < 60;
        let seconds = days(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset;
        valid.then_some((Time { seconds, nanoseconds }, offset))
    }

    /// In the time zone of the user.
    pub fn local(self) -> Local {
        let (offset, zone) = sys::time_zone(self.seconds);
        self.at(offset, zone)
    }

    pub fn utc(self) -> Local {
        self.at(0, "UTC".into())
    }

    fn at(self, offset: i32, zone: String) -> Local {
        let seconds = self.seconds + i64::from(offset);
        let (year, month, day) = date(seconds.div_euclid(86_400));
        let time = seconds.rem_euclid(86_400) as u32;
        let (hour, minute, second) = (time / 3600, time / 60 % 60, time % 60);
        Local {
            year,
            month,
            day,
            hour,
            minute,
            second,
            nanoseconds: self.nanoseconds,
            offset,
            zone,
        }
    }
}

impl Local {
    /// In the time zone that the text names. It only has a name if it is the one of the user.
    pub fn parse(text: &str) -> Option<Local> {
        let (time, offset) = Time::parse_with_offset(text)?;
        let local = time.local();
        Some(match offset as i32 {
            _ if text.ends_with('Z') => time.utc(),
            offset if offset == local.offset => local,
            offset => time.at(offset, String::new()),
        })
    }

    fn date_and_time(&self, between: char) -> String {
        let Local { year, month, day, hour, minute, second, .. } = self;
        format!("{year:04}-{month:02}-{day:02}{between}{hour:02}:{minute:02}:{second:02}")
    }

    fn offset(&self, colon: &str) -> String {
        let sign = if self.offset < 0 { '-' } else { '+' };
        let minutes = self.offset.unsigned_abs() / 60;
        format!("{sign}{:02}{colon}{:02}", minutes / 60, minutes % 60)
    }

    /// `2026-12-23T22:43:35+01:00`
    pub fn rfc3339(&self) -> String {
        self.date_and_time('T') + &self.zone_suffix()
    }

    /// The same with a fraction of `digits`, or as short as possible.
    pub fn rfc3339_nano(&self, digits: Option<usize>) -> String {
        let mut fraction = format!(".{:09}", self.nanoseconds);
        match digits {
            Some(digits) => fraction.truncate(digits + 1),
            None => {
                let length = fraction.trim_end_matches('0').trim_end_matches('.').len();
                fraction.truncate(length);
            }
        }
        self.date_and_time('T') + &fraction + &self.zone_suffix()
    }

    fn zone_suffix(&self) -> String {
        if self.offset == 0 { "Z".into() } else { self.offset(":") }
    }

    /// `2026-12-23 22:43:35 +0100 CET`, how Go prints a time.
    pub fn display(&self) -> String {
        let mut fraction = format!(".{:09}", self.nanoseconds);
        let length = fraction.trim_end_matches('0').trim_end_matches('.').len();
        fraction.truncate(length);
        let zone = if self.zone.is_empty() { self.offset("") } else { self.zone.clone() };
        format!("{}{fraction} {} {zone}", self.date_and_time(' '), self.offset(""))
    }

    /// `Wed Dec 23 22:43:35 2026`
    pub fn ansi_c(&self) -> String {
        const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
        const MONTHS: [&str; 12] =
            ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        let Local { year, month, day, hour, minute, second, .. } = self;
        let days = days(*year, (*month).into(), (*day).into());
        let weekday = DAYS[days.rem_euclid(7) as usize];
        let month = MONTHS[*month as usize - 1];
        format!("{weekday} {month} {day:2} {hour:02}:{minute:02}:{second:02} {year}")
    }
}

fn days_in_month(year: i64, month: i64) -> i64 {
    let next = if month == 12 { days(year + 1, 1, 1) } else { days(year, month + 1, 1) };
    next - days(year, month, 1)
}

/// The days from 1970 to a date.
///
/// This counts in years that begin in March, so that a leap day is always the last day of a year.
pub fn days(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let cycle = year.div_euclid(400);
    let year = year.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    cycle * 146_097 + year * 365 + year / 4 - year / 100 + day_of_year - 719_468
}

/// The opposite: year, month and day.
fn date(days: i64) -> (i64, u32, u32) {
    let days = days + 719_468;
    let (cycle, day) = (days.div_euclid(146_097), days.rem_euclid(146_097));
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    let day = day - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    (cycle * 400 + year + i64::from(month <= 2), month as u32, day as u32)
}

/// `1h30m`, in nanoseconds.
pub fn parse_duration(text: &str) -> Result<i64, String> {
    let invalid = || Err(format!("time: invalid duration {}", quote(text)));
    let (negative, mut rest) = match text.strip_prefix(['+', '-']) {
        Some(rest) => (text.starts_with('-'), rest),
        None => (false, text),
    };
    if rest == "0" {
        return Ok(0);
    }
    if rest.is_empty() {
        return invalid();
    }
    let mut total: i128 = 0;
    while !rest.is_empty() {
        let length = rest.bytes().take_while(|b| b.is_ascii_digit() || *b == b'.').count();
        let number = &rest[..length];
        if number.is_empty() || number == "." || number.matches('.').count() > 1 {
            return invalid();
        }
        rest = &rest[length..];
        let length = rest.bytes().take_while(|b| !b.is_ascii_digit() && *b != b'.').count();
        let unit = &rest[..length];
        rest = &rest[length..];
        let size: i64 = match unit {
            "" => return Err(format!("time: missing unit in duration {}", quote(text))),
            "ns" => 1,
            "us" | "µs" | "μs" => 1000,
            "ms" => 1_000_000,
            "s" => SECOND,
            "m" => 60 * SECOND,
            "h" => 3600 * SECOND,
            _ => {
                return Err(format!(
                    "time: unknown unit {} in duration {}",
                    quote(unit),
                    quote(text)
                ));
            }
        };
        let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
        total += whole.parse::<i128>().unwrap_or(0) * i128::from(size);
        let fraction: f64 = format!("0.{fraction}0").parse().unwrap_or(0.0);
        total += (fraction * size as f64) as i128;
    }
    i64::try_from(if negative { -total } else { total }).or_else(|_| invalid())
}

/// `1h30m0s`
pub fn duration(nanoseconds: i64) -> String {
    if nanoseconds == 0 {
        return "0s".into();
    }
    let sign = if nanoseconds < 0 { "-" } else { "" };
    let total = nanoseconds.unsigned_abs();
    let with_fraction = |whole: u64, fraction: u64, digits: usize| {
        let text = format!("{whole}.{fraction:0digits$}");
        text.trim_end_matches('0').trim_end_matches('.').to_owned()
    };
    if total < 1_000 {
        return format!("{sign}{total}ns");
    }
    if total < 1_000_000 {
        return format!("{sign}{}µs", with_fraction(total / 1000, total % 1000, 3));
    }
    if total < SECOND as u64 {
        return format!("{sign}{}ms", with_fraction(total / 1_000_000, total % 1_000_000, 6));
    }
    let seconds = total / SECOND as u64;
    let last = with_fraction(seconds % 60, total % SECOND as u64, 9);
    match (seconds / 3600, seconds / 60 % 60) {
        (0, 0) => format!("{sign}{last}s"),
        (0, minutes) => format!("{sign}{minutes}m{last}s"),
        (hours, minutes) => format!("{sign}{hours}h{minutes}m{last}s"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_writes_times() {
        let time = Time::parse("2024-02-29T12:34:56.5Z").unwrap();
        assert_eq!(time, Time { seconds: 1_709_210_096, nanoseconds: 500_000_000 });
        assert_eq!(time.utc().rfc3339(), "2024-02-29T12:34:56Z");
        assert_eq!(time.utc().rfc3339_nano(None), "2024-02-29T12:34:56.5Z");
        assert_eq!(time.utc().display(), "2024-02-29 12:34:56.5 +0000 UTC");
        assert_eq!(time.utc().ansi_c(), "Thu Feb 29 12:34:56 2024");
        assert_eq!(Time::parse("2024-02-29T13:34:56.5+01:00"), Some(time));
        assert_eq!(Time::parse("2023-02-29T12:34:56Z"), None);
        assert_eq!(Time::parse("0001-01-01T00:00:00Z"), Some(Time::ZERO));
    }

    #[test]
    fn reads_and_writes_durations() {
        for (text, nanoseconds, back) in [
            ("1h30m", 5400 * SECOND, "1h30m0s"),
            ("1.5s", 1_500_000_000, "1.5s"),
            ("0", 0, "0s"),
            ("250ms", 250_000_000, "250ms"),
            ("-2m", -120 * SECOND, "-2m0s"),
            ("1500us", 1_500_000, "1.5ms"),
        ] {
            assert_eq!(parse_duration(text), Ok(nanoseconds));
            assert_eq!(duration(nanoseconds), back);
        }
        assert_eq!(parse_duration("5"), Err("time: missing unit in duration \"5\"".into()));
        assert_eq!(parse_duration("x"), Err("time: invalid duration \"x\"".into()));
    }
}
