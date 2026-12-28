//! Go's patterns for names. Docker has them for images, Docker Compose for services, and Dockerfiles
//! for files.

/// Whether a pattern such as `*.txt` fits a whole name. `*` stands for anything without a slash,
/// `?` for one character, and `[a-z]` or `[^a-z]` for one of several. Fails if the pattern is not
/// valid.
pub fn matches(pattern: &str, name: &str) -> Result<bool, String> {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let tokens = tokens(&pattern)?;
    // Where the last star was, and how much of the name it has taken.
    let mut star = None;
    let (mut token, mut position) = (0, 0);
    while position < name.len() || token < tokens.len() {
        let c = name.get(position).copied();
        match (tokens.get(token), c) {
            (Some(Token::Star), _) => {
                star = Some((token, position));
                token += 1;
                continue;
            }
            (Some(one), Some(c)) if one.fits(c) => {
                token += 1;
                position += 1;
                continue;
            }
            _ => {}
        }
        // Try again, with one more character for the last star.
        match star {
            Some((at, taken)) if name.get(taken).is_some_and(|c| *c != '/') => {
                star = Some((at, taken + 1));
                token = at + 1;
                position = taken + 1;
            }
            _ => return Ok(false),
        }
    }
    Ok(true)
}

enum Token {
    Star,
    Any,
    One(char),
    Class { excludes: bool, ranges: Vec<(char, char)> },
}

impl Token {
    fn fits(&self, c: char) -> bool {
        match self {
            Token::Star => false,
            Token::Any => c != '/',
            Token::One(wanted) => c == *wanted,
            Token::Class { excludes, ranges } => {
                ranges.iter().any(|(first, last)| (*first..=*last).contains(&c)) != *excludes
            }
        }
    }
}

fn tokens(pattern: &[char]) -> Result<Vec<Token>, String> {
    let error = || "syntax error in pattern".to_owned();
    let mut tokens = Vec::new();
    let mut rest = pattern.iter().copied().peekable();
    while let Some(c) = rest.next() {
        tokens.push(match c {
            '*' => Token::Star,
            '?' => Token::Any,
            '\\' => Token::One(rest.next().ok_or_else(error)?),
            '[' => {
                let excludes = rest.next_if_eq(&'^').is_some();
                let mut ranges = Vec::new();
                while ranges.is_empty() || rest.peek() != Some(&']') {
                    let mut one = || match rest.next().ok_or_else(error)? {
                        '-' | ']' => Err(error()),
                        '\\' => rest.next().ok_or_else(error),
                        c => Ok(c),
                    };
                    let first = one()?;
                    let last = match rest.next_if_eq(&'-') {
                        Some(_) => match rest.next().ok_or_else(error)? {
                            '-' | ']' => return Err(error()),
                            '\\' => rest.next().ok_or_else(error)?,
                            c => c,
                        },
                        None => first,
                    };
                    ranges.push((first, last));
                }
                rest.next();
                Token::Class { excludes, ranges }
            }
            c => Token::One(c),
        });
    }
    Ok(tokens)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_names() {
        for (pattern, name, fits) in [
            ("abc", "abc", true),
            ("*", "abc", true),
            ("*c", "abc", true),
            ("a*", "a", true),
            ("a*", "ab/c", false),
            ("a*/b", "abc/b", true),
            ("a*/b", "a/c/b", false),
            ("a*b*c*d*e*/f", "axbxcxdxe/f", true),
            ("a*b*c*d*e*/f", "axbxcxdxexxx/f", true),
            ("a*b*c*d*e*/f", "axbxcxdxe/xxx/f", false),
            ("a*b?c*x", "abxbbxdbxebxczzx", true),
            ("a*b?c*x", "abxbbxdbxebxczzy", false),
            ("ab[c]", "abc", true),
            ("ab[b-d]", "abc", true),
            ("ab[e-g]", "abc", false),
            ("ab[^c]", "abc", false),
            ("ab[^e-g]", "abc", true),
            ("a\\*b", "a*b", true),
            ("a\\*b", "ab", false),
            ("a?b", "a☺b", true),
            ("a[^a]b", "a☺b", true),
            ("[a-ζ]*", "α", true),
            ("*[a-ζ]", "A", false),
            ("a?b", "a/b", false),
            ("[\\]a]", "]", true),
            ("[\\-x]", "-", true),
            ("*x", "xxx", true),
            ("", "", true),
            ("", "a", false),
        ] {
            assert_eq!(matches(pattern, name), Ok(fits), "{pattern} {name}");
        }
        for bad in ["[]a]", "[-]", "[x-]", "[-x]", "a[", "[a-b-c]", "[", "[^", "[^bc", "a\\"] {
            assert!(matches(bad, "a").is_err(), "{bad}");
        }
    }

    /// Trying every place for every star would take years.
    #[test]
    fn needs_little_time() {
        assert_eq!(matches(&("*a".repeat(30) + "b"), &"a".repeat(200)), Ok(false));
        assert_eq!(matches(&"*".repeat(100_000), &"a".repeat(100_000)), Ok(true));
    }
}
