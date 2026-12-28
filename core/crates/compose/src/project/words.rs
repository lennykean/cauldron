//! Splits a command into words the way Docker Compose does. That is not how a shell does it.

/// The words, and what is not part of the command because it comes after `;`, `&`, `|`, `<` or `>`.
pub fn split(text: &str) -> Result<(Vec<String>, &str), String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut has_word = false;
    let (mut escaped, mut double, mut single) = (false, false, false);
    let (mut backquote, mut dollar) = (false, false);
    let mut rest = "";
    for (index, c) in text.char_indices() {
        if escaped {
            word.push(c);
            escaped = false;
            has_word = true;
            continue;
        }
        let is_quoted = single || double || backquote || dollar;
        match c {
            '\\' if single => word.push(c),
            '\\' => {
                escaped = true;
                continue;
            }
            ' ' | '\t' | '\r' | '\n' => {
                if is_quoted {
                    word.push(c);
                } else if has_word {
                    words.push(std::mem::take(&mut word));
                    has_word = false;
                }
                continue;
            }
            '`' if !single && !double && !dollar => {
                backquote = !backquote;
                word.push(c);
            }
            ')' if !single && !double && !backquote => {
                dollar = !dollar;
                word.push(c);
            }
            '(' if !single && !double && !backquote => {
                if dollar || !word.ends_with('$') {
                    return Err(invalid());
                }
                dollar = true;
                word.push(c);
                continue;
            }
            '"' if !single && !dollar => {
                has_word |= double;
                double = !double;
                continue;
            }
            '\'' if !double && !dollar => {
                has_word |= single;
                single = !single;
                continue;
            }
            ';' | '&' | '|' | '<' | '>' if !is_quoted => {
                // `2>` is a redirection, and not the word `2`.
                if c == '>' && word.starts_with(|c: char| c.is_ascii_digit()) {
                    has_word = false;
                }
                rest = &text[index..];
                break;
            }
            _ => word.push(c),
        }
        has_word = true;
    }
    if has_word {
        words.push(word);
    }
    if escaped || single || double || backquote || dollar {
        return Err(invalid());
    }
    Ok((words, rest))
}

fn invalid() -> String {
    "invalid command line string".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_commands() {
        let cases: [(&str, &[&str], &str); 10] = [
            ("", &[], ""),
            ("a  b\tc", &["a", "b", "c"], ""),
            (r#"sh -c "echo \"hi\" 'x'""#, &["sh", "-c", r#"echo "hi" 'x'"#], ""),
            (r"a\ b '\n' ''", &["a b", r"\n", ""], ""),
            ("a && b", &["a"], "&& b"),
            ("a 2>b", &["a"], ">b"),
            ("echo $(date +%s) `x y`", &["echo", "$(date +%s)", "`x y`"], ""),
            ("x\"y z\"'a'", &["xy za"], ""),
            ("a\nb", &["a", "b"], ""),
            ("$A ${B}", &["$A", "${B}"], ""),
        ];
        for (text, words, rest) in cases {
            let words = words.iter().map(|word| word.to_string()).collect();
            assert_eq!(split(text), Ok((words, rest)), "{text}");
        }
        for text in ["a 'b", "a \"b", "a (b)", "a\\", "a )"] {
            assert!(split(text).is_err(), "{text}");
        }
    }
}
