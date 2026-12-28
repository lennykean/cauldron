//! The names of signals, with Linux's numbers on x86-64.

pub const HUP: u8 = 1;
pub const KILL: u8 = 9;
pub const TERM: u8 = 15;

const LAST: u8 = 64;
const FIRST_REAL_TIME: u8 = 34;

const NAMES: [&str; 31] = [
    "HUP", "INT", "QUIT", "ILL", "TRAP", "ABRT", "BUS", "FPE", "KILL", "USR1", "SEGV", "USR2",
    "PIPE", "ALRM", "TERM", "STKFLT", "CHLD", "CONT", "STOP", "TSTP", "TTIN", "TTOU", "URG",
    "XCPU", "XFSZ", "VTALRM", "PROF", "WINCH", "IO", "PWR", "SYS",
];

/// Reads `SIGTERM`, `term`, `15` or `SIGRTMIN+3`.
pub fn parse(text: &str) -> Option<u8> {
    if let Ok(number) = text.parse::<u8>() {
        return (1..=LAST).contains(&number).then_some(number);
    }
    let upper = text.to_ascii_uppercase();
    let name = upper.strip_prefix("SIG").unwrap_or(&upper);
    if let Some(position) = NAMES.iter().position(|known| *known == name) {
        return Some(position as u8 + 1);
    }
    let (base, offset) = match name {
        "IOT" => return Some(6),
        "CLD" => return Some(17),
        "POLL" => return Some(29),
        "RTMIN" => (FIRST_REAL_TIME, 0),
        "RTMAX" => (LAST, 0),
        _ => match (name.strip_prefix("RTMIN+"), name.strip_prefix("RTMAX-")) {
            (Some(offset), _) => (FIRST_REAL_TIME, offset.parse::<i16>().ok()?),
            (_, Some(offset)) => (LAST, -offset.parse::<i16>().ok()?),
            _ => return None,
        },
    };
    let number = u8::try_from(i16::from(base) + offset).ok()?;
    (FIRST_REAL_TIME..=LAST).contains(&number).then_some(number)
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn reads_names_and_numbers() {
        for (text, number) in [
            ("SIGTERM", 15),
            ("term", 15),
            ("9", 9),
            ("SIGHUP", 1),
            ("SIGSYS", 31),
            ("SIGWINCH", 28),
            ("SIGRTMIN+3", 37),
            ("RTMAX-1", 63),
        ] {
            assert_eq!(parse(text), Some(number), "{text}");
        }
        for bad in ["", "FOO", "0", "65", "SIG", "RTMIN+99", "RTMIN--1"] {
            assert_eq!(parse(bad), None, "{bad:?} was accepted");
        }
    }
}
