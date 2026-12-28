//! Extended attributes: names with values, which a file system keeps without knowing what they mean.
//!
//! In images and in the journal, all attributes of a file are one row of bytes. For each of them, it
//! has the length of the name, the name, the length of the value, and the value.

use alloc::vec::Vec;
use wci_file_system::{Error, Result, Rule};

/// How long the row can be, about as in the file systems that Docker usually has. It stays in
/// memory that all containers share, so one of them must not fill that with a few calls.
const MAX: usize = 4096;

/// All names and values.
pub fn all(mut row: &[u8]) -> impl Iterator<Item = (&[u8], &[u8])> {
    let mut part = move || {
        let (length, rest) = row.split_first_chunk::<4>()?;
        let (part, rest) = rest.split_at_checked(u32::from_le_bytes(*length) as usize)?;
        row = rest;
        Some(part)
    };
    core::iter::from_fn(move || Some((part()?, part()?)))
}

pub fn find<'a>(row: &'a [u8], name: &[u8]) -> Option<&'a [u8]> {
    all(row).find(|(other, _)| *other == name).map(|(_, value)| value)
}

/// Adds an attribute that is not there yet.
pub fn add(row: &mut Vec<u8>, name: &[u8], value: &[u8]) {
    for part in [name, value] {
        row.extend_from_slice(&(part.len() as u32).to_le_bytes());
        row.extend_from_slice(part);
    }
}

/// Makes the row that comes after a change. Without a value, the attribute goes away.
pub fn change(row: &[u8], name: &[u8], value: Option<&[u8]>, rule: Rule) -> Result<Vec<u8>> {
    match (find(row, name).is_some(), value, rule) {
        (true, Some(_), Rule::IfNew) => return Err(Error::EXISTS),
        (false, None, _) | (false, _, Rule::IfThere) => return Err(Error::NO_DATA),
        _ => {}
    }
    let mut new = Vec::new();
    all(row)
        .filter(|(other, _)| *other != name)
        .for_each(|(name, value)| add(&mut new, name, value));
    if let Some(value) = value {
        add(&mut new, name, value);
    }
    if new.len() > MAX { Err(Error::NO_SPACE) } else { Ok(new) }
}

/// How `read_extended` answers for a file with this row.
pub fn read(row: &[u8], name: &[u8], to: &mut [u8]) -> Result<usize> {
    let value = find(row, name).ok_or(Error::NO_DATA)?;
    if let Some(to) = to.get_mut(..value.len()) {
        to.copy_from_slice(value);
    }
    Ok(value.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn a_change_only_concerns_one_name() {
        let mut row = Vec::new();
        add(&mut row, b"user.a", b"1");
        add(&mut row, b"user.empty", b"");
        let set = |row: &[u8], name, value, rule| change(row, name, Some(value), rule);

        let more = set(&row, b"user.b", b"\0\xff", Rule::IfNew).unwrap();
        let expected: [(&[u8], &[u8]); 3] =
            [(b"user.a", b"1"), (b"user.empty", b""), (b"user.b", b"\0\xff")];
        assert_eq!(all(&more).collect::<Vec<_>>(), expected);
        assert_eq!(set(&more, b"user.b", b"", Rule::IfNew), Err(Error::EXISTS));
        assert_eq!(set(&more, b"user.c", b"", Rule::IfThere), Err(Error::NO_DATA));

        let replaced = set(&more, b"user.a", b"other", Rule::IfThere).unwrap();
        assert_eq!(find(&replaced, b"user.a"), Some(&b"other"[..]));
        assert_eq!(all(&replaced).count(), 3);
        assert_eq!(change(&more, b"user.b", None, Rule::Always).unwrap(), row);
        assert_eq!(change(&row, b"user.b", None, Rule::Always), Err(Error::NO_DATA));
        assert_eq!(set(&row, b"user.b", &vec![0; MAX], Rule::Always), Err(Error::NO_SPACE));
    }

    #[test]
    fn reading_says_how_much_room_a_value_needs() {
        let mut row = Vec::new();
        add(&mut row, b"name", b"value");
        let mut buffer = [0; 6];
        assert_eq!(read(&row, b"name", &mut buffer[..4]), Ok(5));
        assert_eq!(buffer, [0; 6]);
        assert_eq!(read(&row, b"name", &mut buffer), Ok(5));
        assert_eq!(&buffer, b"value\0");
        assert_eq!(read(&row, b"nam", &mut []), Err(Error::NO_DATA));
    }
}
