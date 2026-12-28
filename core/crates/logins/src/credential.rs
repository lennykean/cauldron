//! How Git asks for a login. It calls a "credential helper" with `get`, `store` or `erase`, and writes
//! lines such as `host=github.com` to it, see `git help git-credential`.
//!
//! Git before 2.31 may not know this setting, and SSH never does. They run a program with a sentence
//! for people instead: `GIT_ASKPASS` and `SSH_ASKPASS`.

use crate::place::Address;

/// What Git knows already.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Credential {
    pub address: Address,
    /// Only with `store` and `erase`.
    pub secret: Option<String>,
    /// What the server calls itself.
    pub realm: Option<String>,
}

/// Where Git goes if Scry is its only way out, see `docs/networking.md`.
const SCRY: &str = "http://scry";

/// Git gives up at once, instead of asking in the terminal.
pub const QUIT: &str = "quit=1\n";

/// `lines` are the command lines from the program that asks up to the first one. Git leaves out the
/// path unless somebody has set `credential.useHttpPath`, but its own command line has it:
/// `git remote-https origin https://github.com/acme/shop.git`.
///
/// Nothing if this is about something that is no web server, such as an e-mail account.
pub fn read(text: &str, lines: &[Vec<String>]) -> Option<Credential> {
    let (mut protocol, mut host, mut path, mut account, mut secret, mut realm) =
        (None, None, None, None, None, None);
    for line in text.lines() {
        let Some((name, value)) = line.split_once('=') else { continue };
        let value = value.to_owned();
        match name {
            "protocol" => protocol = Some(value),
            "host" => host = Some(value),
            "path" => path = Some(value),
            "username" => account = Some(value),
            "password" => secret = Some(value),
            "wwwauth[]" => realm = realm.or(realm_in(&value)),
            _ => {}
        }
    }
    let server = format!("{}://{}", protocol?, host?);
    let known = |path: &str| Address::parse(&format!("{server}/{path}"));
    let mut in_lines =
        lines.iter().flatten().filter_map(|word| Address::parse(word).map(|it| (word, it)));
    let mut address = if server == SCRY {
        // The real server is only in the address: `http://scry/https/github.com/acme/shop.git`.
        path.as_deref().and_then(known).or_else(|| {
            in_lines.find(|(word, _)| word.starts_with(SCRY)).map(|(_, address)| address)
        })?
    } else {
        let address = Address::parse(&server)?;
        let repository = match path {
            Some(path) => known(&path),
            None => in_lines.find(|(_, it)| it.site == address.site).map(|(_, address)| address),
        };
        repository.unwrap_or(address)
    };
    address.account = account.or(address.account);
    // This one did not work, or Git would not ask.
    address.secret = None;
    Some(Credential { address, secret, realm })
}

/// `Basic realm="GitHub"` is `GitHub`.
pub fn realm_in(challenge: &str) -> Option<String> {
    let at = challenge.to_ascii_lowercase().find("realm=\"")? + "realm=\"".len();
    let (realm, _) = challenge[at..].split_once('"')?;
    (!realm.is_empty()).then(|| crate::words::plain(realm, 40))
}

pub fn answer(account: &str, secret: &str) -> String {
    format!("username={account}\npassword={secret}\n")
}

/// Git reads lines, and HTTP ends the name at the first colon.
pub fn is_possible(account: &str, secret: &str) -> bool {
    let is_line = |text: &str| !text.chars().any(char::is_control);
    is_line(account) && is_line(secret) && !account.contains(':') && !secret.is_empty()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    Account,
    Secret,
}

/// `Password for 'https://ada@github.com': `. Nothing if it is something else, for example from SSH.
pub fn read_sentence(sentence: &str) -> Option<(Part, Address)> {
    let sentence = sentence.trim();
    let sentence = sentence.strip_suffix(':').unwrap_or(sentence).strip_suffix('\'')?;
    let (part, address) = if let Some(address) = sentence.strip_prefix("Username for '") {
        (Part::Account, address)
    } else {
        (Part::Secret, sentence.strip_prefix("Password for '")?)
    };
    Some((part, Address::parse(address)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn by(address: &str) -> Vec<Vec<String>> {
        let line = |text: &str| text.split(' ').map(str::to_owned).collect();
        vec![line(&format!("git remote-https origin {address}")), line("git push"), line("bash")]
    }

    #[test]
    fn has_the_server_the_account_and_the_repository() {
        let text = "capability[]=authtype\nprotocol=https\nhost=git.example.com:3000\n\
                    username=ada\nwwwauth[]=Basic realm=\"Gitea\"\nwwwauth[]=Basic realm=\"x\"\n";
        let asked = read(text, &by("https://git.example.com:3000/acme/shop.git")).unwrap();
        assert_eq!(asked.address.place(), "git.example.com:3000/acme/shop");
        assert_eq!(asked.address.account.as_deref(), Some("ada"));
        assert_eq!((asked.secret, asked.realm.as_deref()), (None, Some("Gitea")));

        let asked = read("protocol=https\nhost=github.com\npath=acme/shop.git\n", &[]).unwrap();
        assert_eq!(asked.address.place(), "github.com/acme/shop");
        let asked =
            read("protocol=https\nhost=github.com\n", &by("https://gitlab.com/a/b")).unwrap();
        assert_eq!(
            asked.address.place(),
            "github.com",
            "the address of another server says nothing"
        );
    }

    #[test]
    fn names_the_real_server_behind_scry() {
        let text = "protocol=http\nhost=scry\n";
        let asked = read(text, &by("http://scry/https/github.com/acme/shop.git")).unwrap();
        assert_eq!(asked.address.place(), "github.com/acme/shop");
        let asked = read(&format!("{text}path=https/github.com/acme/shop.git\n"), &[]).unwrap();
        assert_eq!(asked.address.place(), "github.com/acme/shop");
        assert_eq!(read(text, &by("https://github.com/acme/shop.git")), None);
        assert_eq!(read(text, &[]), None);
    }

    #[test]
    fn other_things_are_no_questions_for_us() {
        for text in ["", "protocol=smtp\nhost=mail.example.com\n", "host=github.com\n", "a\nb"] {
            assert_eq!(read(text, &[]), None, "{text:?}");
        }
    }

    #[test]
    fn has_what_has_worked() {
        let text = "protocol=https\nhost=github.com\nusername=ada\npassword=a=b\n";
        assert_eq!(read(text, &[]).unwrap().secret.as_deref(), Some("a=b"));
        assert_eq!(answer("ada", "a=b"), "username=ada\npassword=a=b\n");
    }

    #[test]
    fn a_login_cannot_have_further_lines() {
        assert!(is_possible("ada", "päss:w@rd/%"));
        assert!(is_possible("", "token"));
        for (account, secret) in [("ada", "a\nhost=x"), ("ada\r", "a"), ("a:b", "c"), ("ada", "")] {
            assert!(!is_possible(account, secret), "{account:?} {secret:?}");
        }
    }

    #[test]
    fn can_be_a_sentence() {
        let (part, address) = read_sentence("Username for 'https://github.com': ").unwrap();
        assert_eq!((part, address.place().as_str()), (Part::Account, "github.com"));
        let sentence = "Password for 'https://ada%40example.com@github.com': ";
        let (part, address) = read_sentence(sentence).unwrap();
        assert_eq!((part, address.account.as_deref()), (Part::Secret, Some("ada@example.com")));
        for text in ["Enter passphrase for key '/root/.ssh/id_ed25519': ", "", "Password for '"] {
            assert_eq!(read_sentence(text), None, "{text}");
        }
    }
}
