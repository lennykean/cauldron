//! Reads the versions of languages that projects write down, exactly or as a range.

/// The numbers of a version: `22`, `3.12` or `1.75.0`, also with `v`, `go` or `python-` in front.
/// Nothing for names such as `latest`.
pub fn exact(text: &str) -> Option<Vec<u32>> {
    let start = text.find(|letter: char| letter.is_ascii_digit())?;
    let (name, rest) = text.split_at(start);
    let is_known =
        ["", "v", "go", "python-", "ruby-", "node-", "java-", "net", "="].contains(&name.trim());
    let numbers = numbers(rest);
    (is_known && !numbers.is_empty()).then_some(numbers)
}

/// The numbers at the start of a text, as far as they are numbers: `18.x` is only 18.
fn numbers(text: &str) -> Vec<u32> {
    let end = text.find(|letter: char| !letter.is_ascii_digit() && letter != '.');
    let version = &text[..end.unwrap_or(text.len())];
    version.split('.').map_while(|part| part.parse().ok()).collect()
}

/// The first `count` numbers, as in the tag of an image.
pub fn tag(numbers: &[u32], count: usize) -> String {
    let numbers = numbers.iter().take(count).map(u32::to_string);
    numbers.collect::<Vec<_>>().join(".")
}

/// The newest version that a range allows, with `count` numbers. Nothing if every newer one will do,
/// or if this is no range.
///
/// It knows the operators of npm, Python and Composer: `^20`, `>=18 <21`, `~=3.11`, `>=3.9,<3.13`,
/// `18 || 20`, `3.11.*`.
pub fn newest_in(range: &str, count: usize) -> Option<Vec<u32>> {
    // The last alternative is the newest one, as people write them.
    let range = range.rsplit("||").find(|part| !part.trim().is_empty())?;
    // From one version to another.
    let range = match range.rsplit_once(" - ") {
        Some((_, last)) => format!("<={last}"),
        None => range.into(),
    };
    let mut newest: Option<Vec<u32>> = None;
    // It can be a word of its own: `>= 18`.
    let mut operator = String::new();
    for part in range.split([' ', ',']).filter(|part| !part.is_empty()) {
        let start = part.find(|letter: char| letter.is_ascii_digit()).unwrap_or(part.len());
        operator.push_str(part[..start].trim_end_matches('v'));
        let version = numbers(&part[start..]);
        if version.is_empty() {
            continue;
        }
        if let Some(limit) = limit(&std::mem::take(&mut operator), version, count) {
            newest = Some(newest.map_or(limit.clone(), |newest| newest.min(limit)));
        }
    }
    newest
}

/// The newest version that one comparison allows.
fn limit(operator: &str, mut version: Vec<u32>, count: usize) -> Option<Vec<u32>> {
    match operator {
        ">" | ">=" | "!=" => None,
        "<" => {
            // Before 21 comes 20, and before 3.13 comes 3.12. Nobody knows what comes before 4.0.
            version.truncate(count);
            while version.len() > 1 && version.last() == Some(&0) {
                version.pop();
            }
            let last = version.last_mut()?;
            *last = last.checked_sub(1)?;
            (version.len() == count).then_some(version)
        }
        // Newer ones with the same first number will do.
        "^" if count > 1 => None,
        // `~=3.11` and `~3.11` differ, but the version that is written there is always right.
        _ => {
            version.truncate(count);
            (version.len() == count || operator != "~=").then_some(version)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_exact_versions() {
        for (text, version) in [
            ("22", Some(&[22][..])),
            ("v22.11.0", Some(&[22, 11, 0])),
            ("3.12.1", Some(&[3, 12, 1])),
            ("python-3.11.4", Some(&[3, 11, 4])),
            ("net8.0", Some(&[8, 0])),
            ("ruby-3.3.0", Some(&[3, 3, 0])),
            ("lts/jod", None),
            ("pypy3.9", None),
            ("stable", None),
            ("", None),
        ] {
            assert_eq!(exact(text).as_deref(), version, "{text}");
        }
        assert_eq!((tag(&[22, 11, 0], 1), tag(&[3], 2)), ("22".into(), "3".into()));
    }

    #[test]
    fn finds_the_newest_version_in_a_range() {
        for (range, count, version) in [
            (">=18", 1, None),
            (">= 18.0.0", 1, None),
            ("^20.10.0", 1, Some(&[20][..])),
            ("20.x", 1, Some(&[20])),
            ("~22.1", 1, Some(&[22])),
            ("18 || 20 || 22", 1, Some(&[22])),
            ("^18 || >=20", 1, None),
            (">=18 <21", 1, Some(&[20])),
            (">=18.0.0 <21.0.0", 1, Some(&[20])),
            ("18 - 20", 1, Some(&[20])),
            ("*", 1, None),
            ("", 1, None),
            (">=3.9", 2, None),
            (">=3.9,<3.13", 2, Some(&[3, 12])),
            (">=3.9, < 4.0", 2, None),
            ("^3.11", 2, None),
            ("~=3.11", 2, Some(&[3, 11])),
            ("==3.11.*", 2, Some(&[3, 11])),
            ("3.10.4", 2, Some(&[3, 10])),
            (">=3.8,!=3.9.*", 2, None),
        ] {
            assert_eq!(newest_in(range, count).as_deref(), version, "{range}");
        }
    }
}
