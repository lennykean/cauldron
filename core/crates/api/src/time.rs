use serde::{Deserialize, Serialize};
use std::fmt::Write;
use std::time::Duration;

/// Nanoseconds since 1970, in UTC.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
pub struct Time(pub u64);

const SECOND: u64 = 1_000_000_000;

impl Time {
    /// For something that has not happened yet.
    pub const NEVER: Time = Time(0);

    pub fn seconds(self) -> u64 {
        self.0 / SECOND
    }

    pub fn milliseconds(self) -> u64 {
        self.0 / 1_000_000
    }

    /// How long after `earlier` this is. Zero if the clock was turned back in between.
    pub fn since(self, earlier: Time) -> Duration {
        Duration::from_nanos(self.0.saturating_sub(earlier.0))
    }

    /// As in Docker's JSON: without zeros at the end, and in year 1 if it never happened.
    pub fn json(self) -> String {
        if self == Time::NEVER {
            return "0001-01-01T00:00:00Z".into();
        }
        let mut text = self.date_and_time();
        if !self.0.is_multiple_of(SECOND) {
            let _ = write!(text, ".{:09}", self.0 % SECOND);
            text.truncate(text.trim_end_matches('0').len());
        }
        text + "Z"
    }

    /// As in Docker's logs: always with nine digits, so that lines stay aligned.
    pub fn log(self) -> String {
        format!("{}.{:09}Z", self.date_and_time(), self.0 % SECOND)
    }

    /// Reads a date from JSON, for example `2026-12-23T13:43:35.27-08:00`. Everything before 1970
    /// means that it never happened.
    pub fn parse_date(text: &str) -> Option<Time> {
        let number = |range: std::ops::Range<usize>| {
            let digits = text.get(range)?;
            digits.bytes().all(|byte| byte.is_ascii_digit()).then(|| digits.parse::<i64>().ok())?
        };
        let is_at = |position: usize, allowed: &[u8]| {
            text.as_bytes().get(position).is_some_and(|byte| allowed.contains(byte))
        };
        let separators = [(4, "-"), (7, "-"), (10, "Tt "), (13, ":"), (16, ":")];
        if !separators.iter().all(|(position, allowed)| is_at(*position, allowed.as_bytes())) {
            return None;
        }
        let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
        let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
        if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 {
            return None;
        }
        let rest = &text[19..];
        let (nanoseconds, zone) = match rest.strip_prefix('.') {
            None => (0, rest),
            Some(rest) => {
                let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
                let digits = &rest[..end.min(9)];
                (format!("{digits:0<9}").parse::<u64>().ok()?, &rest[end..])
            }
        };
        let offset = match zone.split_at_checked(1)? {
            ("Z" | "z", "") => 0,
            (sign @ ("+" | "-"), zone) => {
                let (hours, minutes) = zone.split_once(':')?;
                let minutes = hours.parse::<i64>().ok()? * 60 + minutes.parse::<i64>().ok()?;
                if sign == "+" { minutes * 60 } else { -minutes * 60 }
            }
            _ => return None,
        };
        let seconds = ((days(year, month, day) * 24 + hour) * 60 + minute) * 60 + second - offset;
        let Ok(seconds) = u64::try_from(seconds) else { return Some(Time::NEVER) };
        Some(Time(seconds.checked_mul(SECOND)?.checked_add(nanoseconds)?))
    }

    fn date_and_time(self) -> String {
        let seconds = self.seconds();
        let (year, month, day) = date(seconds / 86400);
        let (hour, minute, second) = (seconds / 3600 % 24, seconds / 60 % 60, seconds % 60);
        format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}")
    }

    /// Reads what clients send as `since` and `until`: seconds, with an optional fraction.
    pub fn parse(text: &str) -> Option<Time> {
        let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
        let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
        if whole.is_empty() || !digits(whole) || !digits(fraction) || fraction.len() > 9 {
            return None;
        }
        let nanoseconds: u64 = format!("{fraction:0<9}").parse().ok()?;
        Some(Time(whole.parse::<u64>().ok()?.checked_mul(SECOND)?.checked_add(nanoseconds)?))
    }

    /// Reads what people write as a filter: `24h` for a day ago, a date with or without a time, or
    /// seconds.
    pub fn parse_relative(text: &str, now: Time) -> Option<Time> {
        if let Some(ago) = parse_duration(text) {
            return Some(Time(now.0.saturating_sub(u64::try_from(ago.as_nanos()).ok()?)));
        }
        // Without a zone, it is UTC.
        let complete = match text.len() {
            10 => format!("{text}T00:00:00Z"),
            13 => format!("{text}:00:00Z"),
            16 => format!("{text}:00Z"),
            19 => format!("{text}Z"),
            _ => text.into(),
        };
        Time::parse(text).or_else(|| Time::parse_date(&complete))
    }
}

/// Reads a duration as Go writes it, for example `1h30m`, `1.5s` or `300ms`.
pub fn parse_duration(text: &str) -> Option<Duration> {
    const UNITS: [(&str, f64); 7] = [
        ("ns", 1.0),
        ("us", 1e3),
        ("\u{b5}s", 1e3),
        ("ms", 1e6),
        ("s", 1e9),
        ("m", 60e9),
        ("h", 3600e9),
    ];
    let mut rest = text;
    let mut nanoseconds = 0.0;
    while !rest.is_empty() {
        let end = rest.find(|c: char| !c.is_ascii_digit() && c != '.')?;
        let number: f64 = rest[..end].parse().ok()?;
        rest = &rest[end..];
        let end = rest.find(|c: char| c.is_ascii_digit() || c == '.').unwrap_or(rest.len());
        let (_, unit) = UNITS.iter().find(|(name, _)| *name == &rest[..end])?;
        nanoseconds += number * unit;
        rest = &rest[end..];
    }
    (!text.is_empty() && nanoseconds < u64::MAX as f64)
        .then(|| Duration::from_nanos(nanoseconds.round() as u64))
}

/// Year, month and day from the number of days since 1970.
///
/// This counts in years that begin in March, so that a leap day is always the last day of a year.
/// The calendar repeats every 400 years, which are 146,097 days.
fn date(days: u64) -> (u64, u64, u64) {
    let days = days + 719_468; // From March 1 in year 0 to January 1, 1970.
    let (cycle, day) = (days / 146_097, days % 146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    let day = day - (153 * month + 2) / 5 + 1;
    let month = if month < 10 { month + 3 } else { month - 9 };
    (cycle * 400 + year + u64::from(month <= 2), month, day)
}

/// The number of days from 1970 to a date. The other way round as [`date`], and in the same way.
fn days(year: i64, month: i64, day: i64) -> i64 {
    let (year, month) = if month > 2 { (year, month - 3) } else { (year - 1, month + 9) };
    365 * year + year.div_euclid(4) - year.div_euclid(100)
        + year.div_euclid(400)
        + (153 * month + 2) / 5
        + day
        - 1
        - 719_468
}

/// How long something took, in Docker's words: `About a minute`, `3 hours`.
pub fn in_words(time: Duration) -> String {
    let seconds = time.as_secs();
    let minutes = seconds / 60;
    let hours = (seconds + 1800) / 3600; // Rounded, as in Docker.
    match (seconds, minutes, hours) {
        (0, ..) => "Less than a second".into(),
        (1, ..) => "1 second".into(),
        (..60, ..) => format!("{seconds} seconds"),
        (_, 1, _) => "About a minute".into(),
        (_, ..60, _) => format!("{minutes} minutes"),
        (.., 1) => "About an hour".into(),
        (.., ..48) => format!("{hours} hours"),
        (.., ..336) => format!("{} days", hours / 24),
        (.., ..1440) => format!("{} weeks", hours / 24 / 7),
        (.., ..17520) => format!("{} months", hours / 24 / 30),
        _ => format!("{} years", seconds / 3600 / 24 / 365),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_are_right() {
        for (seconds, text) in [
            (1, "1970-01-01T00:00:01Z"),
            (951_782_399, "2000-02-28T23:59:59Z"),
            (951_782_400, "2000-02-29T00:00:00Z"),
            (951_868_800, "2000-03-01T00:00:00Z"),
            (1_735_689_599, "2024-12-31T23:59:59Z"),
            (1_797_992_075, "2026-12-23T02:14:35Z"),
            (4_107_542_400, "2100-03-01T00:00:00Z"),
        ] {
            assert_eq!(Time(seconds * SECOND).json(), text);
        }
        assert_eq!(Time::NEVER.json(), "0001-01-01T00:00:00Z");
        assert_eq!(Time(SECOND + 120_000_000).json(), "1970-01-01T00:00:01.12Z");
        assert_eq!(Time(SECOND + 120_000_000).log(), "1970-01-01T00:00:01.120000000Z");
    }

    #[test]
    fn reads_times_from_clients() {
        assert_eq!(Time::parse("5"), Some(Time(5 * SECOND)));
        assert_eq!(Time::parse("5.25"), Some(Time(5 * SECOND + 250_000_000)));
        assert_eq!(Time::parse("5.000000001"), Some(Time(5 * SECOND + 1)));
        for bad in ["", "x", "-1", "1.x", "1.0000000001", "99999999999999999999"] {
            assert_eq!(Time::parse(bad), None, "{bad:?} was accepted");
        }
    }

    #[test]
    fn reads_dates() {
        for (text, seconds) in [
            ("1970-01-01T00:00:00Z", 0),
            ("2025-01-08T12:08:14Z", 1_736_338_094),
            ("2023-05-18T22:34:17Z", 1_684_449_257),
            ("2000-02-29T00:00:00Z", 951_782_400),
            ("2025-01-08T13:08:14+01:00", 1_736_338_094),
            ("2025-01-08T04:08:14-08:00", 1_736_338_094),
            ("0001-01-01T00:00:00Z", 0),
        ] {
            assert_eq!(Time::parse_date(text), Some(Time(seconds * SECOND)), "{text}");
        }
        let precise = Time(1_736_338_094 * SECOND + 120_000_001);
        assert_eq!(Time::parse_date("2025-01-08T12:08:14.120000001Z"), Some(precise));
        assert_eq!(Time::parse_date(&precise.json()), Some(precise));
        for bad in ["", "yesterday", "2025-01-08", "2025-01-08T12:08:14", "2025-13-08T12:08:14Z"] {
            assert_eq!(Time::parse_date(bad), None, "{bad:?} was accepted");
        }
    }

    #[test]
    fn reads_durations_and_times_before_now() {
        for (text, milliseconds) in [("1h30m", 5_400_000), ("1.5s", 1500), ("300ms", 300)] {
            assert_eq!(parse_duration(text), Some(Duration::from_millis(milliseconds)), "{text}");
        }
        for bad in ["", "5", "h", "5x", "1..5s", "-5s", "s5"] {
            assert_eq!(parse_duration(bad), None, "{bad:?} was accepted");
        }
        let now = Time(1_736_338_094 * SECOND);
        for (text, seconds) in [
            ("1m", 1_736_338_034),
            ("1736338000", 1_736_338_000),
            ("2025-01-08", 1_736_294_400),
            ("2025-01-08T12:08", 1_736_338_080),
            ("2025-01-08T12:08:14", 1_736_338_094),
            ("2025-01-08T13:08:14+01:00", 1_736_338_094),
        ] {
            let expected = Some(Time(seconds * SECOND));
            assert_eq!(Time::parse_relative(text, now), expected, "{text}");
        }
        assert_eq!(Time::parse_relative("yesterday", now), None);
    }

    #[test]
    fn durations_read_like_dockers() {
        for (seconds, text) in [
            (0, "Less than a second"),
            (1, "1 second"),
            (59, "59 seconds"),
            (60, "About a minute"),
            (125, "2 minutes"),
            (3599, "59 minutes"),
            (3600, "About an hour"),
            (5400, "2 hours"),
            (47 * 3600, "47 hours"),
            (48 * 3600, "2 days"),
            (14 * 86400, "2 weeks"),
            (60 * 86400, "2 months"),
            (800 * 86400, "2 years"),
        ] {
            assert_eq!(in_words(Duration::from_secs(seconds)), text, "{seconds} seconds");
        }
    }
}
