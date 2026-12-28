//! `--chmod=755` and `--chmod=u+x,go=r`

use crate::go::quote;

const READ: u32 = 0o444;
const WRITE: u32 = 0o222;
const EXECUTE: u32 = 0o111;
const SET_USER: u32 = 0o4000;
const SET_GROUP: u32 = 0o2000;
const STICKY: u32 = 0o1000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    Number(u32),
    Changes(Vec<Change>),
}

/// For example `go-w`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    /// All permissions of the users that it is about.
    whose: u32,
    sign: char,
    permissions: u32,
    /// `X`: files that somebody can already execute, and folders.
    keeps_executable: bool,
    /// `g=u` copies the permissions of one of the three to the others. This is how far they have to
    /// move to the right to become the lowest three bits.
    copied: Option<u32>,
}

impl Mode {
    pub fn parse(text: &str) -> Result<Self, String> {
        let is_number = text.starts_with(|c: char| c.is_ascii_digit());
        if is_number {
            let number = u32::from_str_radix(text, 8).ok().filter(|number| *number <= 0o7777);
            return number.map(Mode::Number).ok_or_else(|| {
                format!(
                    "invalid chmod parameter: '{text}'. it should be octal string and between 0 \
                     and 07777"
                )
            });
        }
        let changes = text.split(',').map(changes).collect::<Option<Vec<_>>>();
        let changes = changes
            .ok_or_else(|| format!("invalid chmod parameter: {}: invalid syntax", quote(text)))?;
        Ok(Mode::Changes(changes.concat()))
    }

    /// The new permissions of a file or folder.
    pub fn apply(&self, mode: u32, is_folder: bool) -> u32 {
        let changes = match self {
            Mode::Number(number) => return *number,
            Mode::Changes(changes) => changes,
        };
        let is_executable = is_folder || mode & EXECUTE != 0;
        changes.iter().fold(mode & 0o7777, |mode, change| {
            let mut permissions = change.permissions;
            if change.keeps_executable && is_executable {
                permissions |= EXECUTE;
            }
            if let Some(shift) = change.copied {
                permissions |= (mode >> shift & 0o7) * EXECUTE;
            }
            let permissions = permissions & change.whose;
            match change.sign {
                '+' => mode | permissions,
                '-' => mode & !permissions,
                _ => mode & !change.whose | permissions,
            }
        })
    }
}

/// Reads one part between commas, such as `u=rw+x`.
fn changes(text: &str) -> Option<Vec<Change>> {
    let start = text.find(['+', '-', '='])?;
    let (users, mut rest) = text.split_at(start);
    let mut whose = 0;
    for user in users.chars() {
        whose |= match user {
            'u' => 0o700 | SET_USER,
            'g' => 0o070 | SET_GROUP,
            'o' => 0o007,
            'a' => 0o777 | SET_USER | SET_GROUP,
            _ => return None,
        };
    }
    if whose == 0 {
        whose = 0o777 | SET_USER | SET_GROUP;
    }
    let mut changes = Vec::new();
    while let Some(sign) = rest.chars().next() {
        let end = rest[1..].find(['+', '-', '=']).map_or(rest.len(), |end| end + 1);
        let mut change =
            Change { whose, sign, permissions: 0, keeps_executable: false, copied: None };
        for permission in rest[1..end].chars() {
            match permission {
                'r' => change.permissions |= READ,
                'w' => change.permissions |= WRITE,
                'x' => change.permissions |= EXECUTE,
                'X' => change.keeps_executable = true,
                's' => change.permissions |= SET_USER | SET_GROUP,
                // It belongs to nobody of the three.
                't' if whose != 0o007 => {
                    change.permissions |= STICKY;
                    change.whose |= STICKY;
                }
                't' => {}
                'u' => change.copied = Some(6),
                'g' => change.copied = Some(3),
                'o' => change.copied = Some(0),
                _ => return None,
            }
        }
        changes.push(change);
        rest = &rest[end..];
    }
    Some(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_permissions() {
        for (text, before, file, folder) in [
            ("755", 0o600, 0o755, 0o755),
            ("4755", 0o600, 0o4755, 0o4755),
            ("+x", 0o644, 0o755, 0o755),
            ("u+x", 0o644, 0o744, 0o744),
            ("go-w", 0o666, 0o644, 0o644),
            ("a=r", 0o777, 0o444, 0o444),
            ("u=rwX,go=rX", 0o600, 0o644, 0o755),
            ("u=rwX,go=rX", 0o700, 0o755, 0o755),
            ("g=u", 0o640, 0o660, 0o660),
            ("g=u-w", 0o640, 0o640, 0o640),
            ("u+s", 0o755, 0o4755, 0o4755),
            ("+t", 0o777, 0o1777, 0o1777),
            ("go=", 0o755, 0o700, 0o700),
            ("u-x,g+w", 0o755, 0o675, 0o675),
        ] {
            let mode = Mode::parse(text).unwrap();
            assert_eq!(format!("{:o}", mode.apply(before, false)), format!("{file:o}"), "{text}");
            assert_eq!(format!("{:o}", mode.apply(before, true)), format!("{folder:o}"), "{text}");
        }
    }

    #[test]
    fn refuses_what_is_no_mode() {
        for bad in ["999", "10000", "77777777777777"] {
            let message = Mode::parse(bad).unwrap_err();
            assert!(message.contains("it should be octal string and between 0 and 07777"));
        }
        for bad in ["foo", "u", "u+q", "+x,", "z+x", ""] {
            assert!(Mode::parse(bad).unwrap_err().ends_with("invalid syntax"), "{bad}");
        }
    }
}
