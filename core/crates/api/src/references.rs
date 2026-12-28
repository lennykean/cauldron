//! A place for the value of a variable that belongs to the person: `${cauldron:STRIPE_KEY}`.
//!
//! Compose files, labels and everything that `inspect` shows only have this. The engine puts the value
//! there when a program starts, if the project may have it. So the value is in no settings, in no image
//! and in no log, and one that somebody changes is there with the next program.

const START: &str = "${cauldron:";

pub fn reference(name: &str) -> String {
    format!("{START}{name}}}")
}

/// The names of all variables that a text has a place for.
pub fn names(text: &str) -> Vec<String> {
    let mut names = Vec::new();
    fill(text, |name| {
        names.push(name.to_owned());
        None
    });
    names
}

/// Puts the values in. Without one, a variable is empty, as in a Compose file. `None` if the text is
/// nothing but the place for a variable that has no value.
pub fn fill(text: &str, mut value: impl FnMut(&str) -> Option<String>) -> Option<String> {
    let mut filled = String::new();
    let mut rest = text;
    let mut is_missing = false;
    while let Some(at) = rest.find(START) {
        let Some((name, after)) = rest[at + START.len()..].split_once('}') else { break };
        filled.push_str(&rest[..at]);
        match value(name) {
            Some(value) => filled.push_str(&value),
            None => is_missing = text == reference(name),
        }
        rest = after;
    }
    filled.push_str(rest);
    (!is_missing).then_some(filled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn values_come_to_their_places() {
        let value = |name: &str| (name == "KEY").then(|| "sk_1".to_owned());
        let key = reference("KEY");
        assert_eq!(key, "${cauldron:KEY}");
        assert_eq!(fill(&key, value).unwrap(), "sk_1");
        assert_eq!(fill(&format!("a {key} b {key}"), value).unwrap(), "a sk_1 b sk_1");
        for text in ["nothing ${HERE}", "", "${cauldron:KEY"] {
            assert_eq!(fill(text, value).unwrap(), text);
        }
        assert_eq!(names(&format!("{key}@{}", reference("OTHER"))), ["KEY", "OTHER"]);
        // A value is only a value, whatever it looks like.
        assert_eq!(fill(&key, |_| Some(reference("OTHER"))).unwrap(), reference("OTHER"));
    }

    #[test]
    fn what_nobody_has_given_is_empty() {
        let key = reference("KEY");
        assert_eq!(fill(&key, |_| None), None);
        assert_eq!(fill(&format!("u:{key}@db"), |_| None).unwrap(), "u:@db");
    }
}
