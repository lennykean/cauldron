/// A date with a time, as YAML has them: `2020-01-01`, or `2020-01-01T10:00:00+01:00`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Date {
    year: u32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    /// The digits behind the point, without zeros at the end.
    fraction: String,
    zone: Zone,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Zone {
    Utc,
    /// In minutes. Not the same as `Utc` if it is zero.
    Offset(i32),
}

impl Date {
    pub fn parse(text: &str) -> Option<Date> {
        let (date, time, zone) = split(text)?;
        let mut parts = date.split('-');
        let year = parts.next()?;
        if year.len() != 4 {
            return None;
        }
        let (month, day) = (parts.next()?, parts.next()?);
        if parts.next().is_some() {
            return None;
        }
        let (time, fraction) = match time.split_once(['.', ',']) {
            Some((time, fraction)) => (time, Some(fraction)),
            None => (time, None),
        };
        let mut parts = time.split(':').map(number);
        let (hour, minute, second) = (parts.next()??, parts.next()??, parts.next()??);
        if parts.next().is_some() {
            return None;
        }
        let fraction = fraction.unwrap_or("0");
        if fraction.is_empty() || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let date = Date {
            year: year.bytes().all(|byte| byte.is_ascii_digit()).then(|| year.parse().ok())??,
            month: number(month)?,
            day: number(day)?,
            hour,
            minute,
            second,
            fraction: fraction[..fraction.len().min(9)].trim_end_matches('0').into(),
            zone,
        };
        date.exists().then_some(date)
    }

    fn exists(&self) -> bool {
        let leap = self.year.is_multiple_of(4)
            && (!self.year.is_multiple_of(100) || self.year.is_multiple_of(400));
        let days = match self.month {
            2 if leap => 29,
            2 => 28,
            4 | 6 | 9 | 11 => 30,
            1..=12 => 31,
            _ => return false,
        };
        (1..=days).contains(&self.day) && self.hour < 24 && self.minute < 60 && self.second < 60
    }

    /// What Go prints: `2020-01-01 10:00:00 +0100 +0100`.
    pub fn long(&self) -> String {
        let zone = match self.zone {
            Zone::Utc => "+0000 UTC".into(),
            Zone::Offset(minutes) => {
                let offset = offset(minutes, "");
                format!("{offset} {offset}")
            }
        };
        format!("{} {} {zone}", self.day(), self.time())
    }

    /// What Go writes to JSON and YAML: `2020-01-01T10:00:00+01:00`.
    pub fn short(&self) -> String {
        let zone = match self.zone {
            Zone::Utc | Zone::Offset(0) => "Z".into(),
            Zone::Offset(minutes) => offset(minutes, ":"),
        };
        format!("{}T{}{zone}", self.day(), self.time())
    }

    fn day(&self) -> String {
        format!("{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }

    fn time(&self) -> String {
        let point = if self.fraction.is_empty() { "" } else { "." };
        let time = format!("{:02}:{:02}:{:02}", self.hour, self.minute, self.second);
        format!("{time}{point}{}", self.fraction)
    }
}

/// Takes the day, the time and the zone apart. A zone needs the letter T in front of the time.
fn split(text: &str) -> Option<(&str, &str, Zone)> {
    if let Some((date, rest)) = text.split_once(['T', 't']) {
        let zone = rest.find(['Z', '+', '-'])?;
        return Some((date, &rest[..zone], self::zone(&rest[zone..])?));
    }
    match text.split_once(' ') {
        Some((date, time)) => Some((date, time, Zone::Utc)),
        None => Some((text, "0:0:0", Zone::Utc)),
    }
}

fn zone(text: &str) -> Option<Zone> {
    if text == "Z" {
        return Some(Zone::Utc);
    }
    let (sign, rest) = text.split_at_checked(1)?;
    let (hours, minutes) = rest.split_once(':')?;
    if hours.len() != 2 || minutes.len() != 2 {
        return None;
    }
    let (hours, minutes) = (number(hours)?, number(minutes)?);
    if hours > 24 || minutes > 59 {
        return None;
    }
    let offset = (hours * 60 + minutes) as i32;
    Some(Zone::Offset(if sign == "-" { -offset } else { offset }))
}

/// One or two digits.
fn number(text: &str) -> Option<u32> {
    let good = matches!(text.len(), 1 | 2) && text.bytes().all(|byte| byte.is_ascii_digit());
    good.then(|| text.parse().ok())?
}

fn offset(minutes: i32, separator: &str) -> String {
    let sign = if minutes < 0 { '-' } else { '+' };
    format!("{sign}{:02}{separator}{:02}", minutes.abs() / 60, minutes.abs() % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_and_writes_dates_like_go() {
        let cases = [
            ("2020-01-01", "2020-01-01 00:00:00 +0000 UTC", "2020-01-01T00:00:00Z"),
            ("2020-1-1 1:2:3.50", "2020-01-01 01:02:03.5 +0000 UTC", "2020-01-01T01:02:03.5Z"),
            (
                "2020-01-01T10:00:00+01:00",
                "2020-01-01 10:00:00 +0100 +0100",
                "2020-01-01T10:00:00+01:00",
            ),
            (
                "2020-01-01T10:00:00+00:00",
                "2020-01-01 10:00:00 +0000 +0000",
                "2020-01-01T10:00:00Z",
            ),
            (
                "2020-01-01t10:00:00.123456789Z",
                "2020-01-01 10:00:00.123456789 +0000 UTC",
                "2020-01-01T10:00:00.123456789Z",
            ),
        ];
        for (text, long, short) in cases {
            let date = Date::parse(text).unwrap();
            assert_eq!(date.long(), long);
            assert_eq!(date.short(), short);
        }
        for text in ["2020-02-30", "2020-01-01 10:00:00Z", "2020-01-01T10:00:00", "20-1-1", "2020"]
        {
            assert_eq!(Date::parse(text), None, "{text}");
        }
    }
}
