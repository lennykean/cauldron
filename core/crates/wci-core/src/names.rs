//! IDs, and names for containers that the user has not named.

use crate::{Engine, Host};
use wci_api::short_id;

/// Docker's rule for the names of containers and volumes. The shortest name has two characters.
pub(crate) fn is_name(text: &str) -> bool {
    text.len() >= 2
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

const FIRST: [&str; 48] = [
    "amber", "bold", "brave", "bright", "calm", "clever", "copper", "cosy", "crisp", "curious",
    "dapper", "eager", "early", "fair", "fancy", "fearless", "gentle", "golden", "happy", "humble",
    "jolly", "keen", "kind", "lively", "lucky", "mellow", "merry", "mighty", "misty", "modest",
    "nimble", "noble", "patient", "polite", "proud", "quick", "quiet", "rapid", "royal", "silent",
    "silver", "sleepy", "snowy", "sunny", "swift", "tidy", "warm", "witty",
];

const SECOND: [&str; 48] = [
    "badger", "beaver", "bison", "crane", "cricket", "dolphin", "falcon", "ferret", "finch", "fox",
    "gecko", "hare", "hawk", "hedgehog", "heron", "ibis", "jackal", "jay", "koala", "lark",
    "lemur", "lynx", "magpie", "marmot", "mole", "moose", "newt", "ocelot", "orca", "osprey",
    "otter", "owl", "panda", "puffin", "quail", "rabbit", "raven", "robin", "salmon", "seal",
    "sparrow", "stork", "tapir", "toad", "trout", "turtle", "walrus", "wren",
];

/// 64 random hexadecimal digits. The first twelve are never all numbers, because then the short form
/// could be mistaken for a number.
pub(crate) fn new_id(host: &impl Host) -> String {
    loop {
        let mut bytes = [0; 32];
        host.random(&mut bytes);
        let id: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        if short_id(&id).bytes().any(|byte| !byte.is_ascii_digit()) {
            return id;
        }
    }
}

impl<H: Host> Engine<H> {
    pub(crate) fn new_id(&self) -> String {
        new_id(&self.host)
    }

    /// A name such as `quiet_otter` that no container has. Adds a number if the first tries fail.
    pub(crate) fn new_name(&self, is_taken: impl Fn(&str) -> bool) -> String {
        let mut attempt = 0;
        loop {
            let [first, second, digits @ ..] = self.random::<4>();
            let mut name = format!(
                "{}_{}",
                FIRST[usize::from(first) % FIRST.len()],
                SECOND[usize::from(second) % SECOND.len()]
            );
            if attempt >= 5 {
                name += &u16::from_le_bytes(digits).to_string();
            }
            if !is_taken(&name) {
                return name;
            }
            attempt += 1;
        }
    }

    pub(crate) fn random<const N: usize>(&self) -> [u8; N] {
        let mut bytes = [0; N];
        self.host.random(&mut bytes);
        bytes
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_dockers_rule_for_names() {
        assert!(["web", "a1", "A.b_c-d"].into_iter().all(is_name));
        assert!(!["", "a", "-a", ".a", "a b", "a/b", "ä1"].into_iter().any(is_name));
    }
}
