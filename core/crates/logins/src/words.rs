//! Text from programs in containers, made fit for people to read.

/// Without what somebody would not see: line breaks, colors, and letters that turn the direction of
/// the text, with which `gnp.exe` looks like `exe.png`. A longer one ends with `…`.
pub fn plain(text: &str, longest: usize) -> String {
    let is_hidden = |letter: char| {
        letter.is_control()
            || matches!(
                letter,
                '\u{00ad}'
                    | '\u{061c}'
                    | '\u{115f}'..='\u{1160}'
                    | '\u{17b4}'..='\u{17b5}'
                    | '\u{180b}'..='\u{180f}'
                    | '\u{200b}'..='\u{200f}'
                    | '\u{2028}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{3164}'
                    | '\u{fe00}'..='\u{fe0f}'
                    | '\u{feff}'
                    | '\u{ffa0}'
                    | '\u{fff0}'..='\u{fffb}'
                    | '\u{e0000}'..='\u{e0fff}'
            )
    };
    let mut words = String::new();
    // Otherwise, a thousand spaces could push something out of sight.
    for word in text.split(|letter: char| letter.is_whitespace() || is_hidden(letter)) {
        if !word.is_empty() {
            if !words.is_empty() {
                words.push(' ');
            }
            words += word;
        }
    }
    shorten(&words, longest)
}

pub fn shorten(text: &str, longest: usize) -> String {
    match text.char_indices().nth(longest) {
        None => text.to_owned(),
        Some(_) => {
            let end = text.char_indices().nth(longest - 1).map_or(0, |(at, _)| at);
            format!("{}…", text[..end].trim_end())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hides_nothing_and_shows_nothing_else() {
        assert_eq!(plain("git push\norigin", 60), "git push origin");
        assert_eq!(plain("\u{1b}[2Jgit\u{202e}hsup", 60), "[2Jgit hsup");
        assert_eq!(plain(&format!("git push{}evil", " ".repeat(900)), 60), "git push evil");
        assert_eq!(plain("gi\u{200b}t", 60), "gi t");
        assert_eq!(plain("Grüße 日本語", 60), "Grüße 日本語");
    }

    #[test]
    fn long_text_gets_shorter() {
        assert_eq!(plain("abcdef", 6), "abcdef");
        assert_eq!(plain("abcdefg", 6), "abcde…");
        assert_eq!(plain("üüüüüüü", 6), "üüüüü…");
    }
}
