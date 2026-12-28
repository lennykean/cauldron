//! Gets repositories.

use crate::helper::Helper;
use crate::programs::Line;
use wci_api::environments::{Login, Reason, Repository};
use wci_compose::docker::Result;
use wci_compose::files::clean;

/// Has Git and a shell.
pub const IMAGE: &str = "alpine/git";

/// Where a repository is, and what of it somebody wants.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Address {
    /// What Git gets. There is never a password in it.
    pub url: String,
    pub branch: Option<String>,
    /// The folder that somebody means, if it is not all of the repository.
    pub folder: Option<String>,
    /// Somebody's proposal, which is on no branch: its place on the server, and a name for it here.
    pub proposal: Option<(String, String)>,
    /// From the address, because many servers show it with a token to copy.
    pub login: Option<Login>,
}

/// Others can start programs, or mean files of the container that clones.
const PROTOCOLS: [&str; 4] = ["https", "http", "ssh", "git"];

/// Without the ending that addresses can have.
pub fn without_ending(address: &str) -> &str {
    let address = address.trim_end_matches('/');
    address.strip_suffix(".git").unwrap_or(address)
}

impl Address {
    /// Reads whatever people copy: an address for Git, the one of a page in Chrome, or only
    /// `acme/shop`.
    pub fn read(text: &str) -> Result<Address, String> {
        let text = text.trim();
        let wrong = || format!("{text:?} is not the address of a Git repository");
        if text.is_empty() || text.starts_with('-') || text.contains(char::is_whitespace) {
            return Err(wrong());
        }
        if let Some((protocol, rest)) = text.split_once("://") {
            let protocol = protocol.to_ascii_lowercase();
            if !PROTOCOLS.contains(&protocol.as_str()) {
                return Err(format!(
                    "Cauldron cannot clone from {protocol}://. The address has to begin with \
                     https://, http://, ssh:// or git://"
                ));
            }
            return Address::of_server(&protocol, rest).ok_or_else(wrong);
        }
        // `ext::` and the like start programs.
        if text.contains("::") {
            return Err(wrong());
        }
        let (start, rest) = text.split_once('/').unwrap_or((text, ""));
        if let Some((host, path)) = text.split_once(':')
            && !host.contains('/')
        {
            let is_port = path.split('/').next().is_some_and(|port| port.parse::<u16>().is_ok());
            if !is_port || host.contains('@') {
                // As for `scp`: git@github.com:acme/shop.git
                let is_good = !host.is_empty() && !path.is_empty();
                let address = Address { url: text.into(), ..Address::default() };
                return is_good.then_some(address).ok_or_else(wrong);
            }
        }
        let name = start.split(':').next().unwrap_or(start);
        if name == "localhost" || name.parse::<std::net::Ipv4Addr>().is_ok() {
            return Address::of_server("http", text).ok_or_else(wrong);
        }
        if start.contains(['.', ':']) {
            return Address::of_server("https", text).ok_or_else(wrong);
        }
        if !start.is_empty() && !rest.is_empty() && !rest.contains('/') {
            return Address::of_server("https", &format!("github.com/{text}")).ok_or_else(wrong);
        }
        Err(wrong())
    }

    /// `rest` is what comes after `https://`.
    fn of_server(protocol: &str, rest: &str) -> Option<Address> {
        let rest = rest.split(['?', '#']).next().unwrap_or(rest);
        let (server, path) = rest.split_once('/')?;
        let (user, host) = match server.rsplit_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, server),
        };
        let path = path.trim_matches('/');
        if host.is_empty() || path.is_empty() {
            return None;
        }
        // With SSH, the user belongs to the address, and there is no password.
        let is_web = protocol.starts_with("http");
        let (login, prefix) = match user {
            Some(user) if is_web => (Some(login(user)), String::new()),
            Some(user) => (None, format!("{}@", user.split(':').next().unwrap_or(user))),
            None => (None, String::new()),
        };
        let page = if is_web { Page::read(host, path) } else { Page::new(path) };
        Some(Address {
            url: format!("{protocol}://{prefix}{host}/{}", page.repository),
            branch: page.branch.filter(|branch| !branch.is_empty()),
            folder: page.folder.as_deref().and_then(folder_in),
            proposal: page.proposal,
            login,
        })
    }

    /// What the branch and the folder can be. The page of a server has both in one path, and
    /// `tree/fix/cart` can be the branch `fix/cart`, or the folder `cart` in the branch `fix`.
    pub fn choices(&self) -> Vec<Address> {
        let mut all = vec![self.clone()];
        let branch = self.branch.as_deref().filter(|_| self.folder.is_none()).unwrap_or_default();
        let ends = branch.rmatch_indices('/').map(|(end, _)| branch.split_at(end));
        all.extend(ends.filter(|(branch, _)| !branch.is_empty()).map(|(branch, folder)| Address {
            branch: Some(branch.into()),
            folder: folder_in(folder),
            ..self.clone()
        }));
        all
    }

    /// `github.com/acme/shop`
    pub fn for_people(&self) -> String {
        format!("{}/{}", self.host(), self.path())
    }

    /// `github.com`
    pub fn host(&self) -> &str {
        self.server_and_path().0
    }

    /// `acme/shop`
    pub fn path(&self) -> &str {
        without_ending(self.server_and_path().1.trim_start_matches('/'))
    }

    pub fn uses_ssh(&self) -> bool {
        self.url.starts_with("ssh://") || !self.url.contains("://")
    }

    fn server_and_path(&self) -> (&str, &str) {
        let (server, path) = match self.url.split_once("://") {
            Some((_, rest)) => rest.split_once('/').unwrap_or((rest, "")),
            None => self.url.split_once(':').unwrap_or((&self.url, "")),
        };
        (server.rsplit_once('@').map_or(server, |(_, server)| server), path)
    }
}

fn login(text: &str) -> Login {
    let (username, password) = text.split_once(':').unwrap_or((text, ""));
    Login { username: decode(username), password: decode(password) }
}

/// Replaces `%40` with `@`, and so on.
fn decode(text: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = text.as_bytes();
    while let [first, others @ ..] = rest {
        let digits = others.get(..2).and_then(|digits| std::str::from_utf8(digits).ok());
        match digits.and_then(|digits| u8::from_str_radix(digits, 16).ok()) {
            Some(byte) if *first == b'%' => {
                bytes.push(byte);
                rest = &others[2..];
            }
            _ => {
                bytes.push(*first);
                rest = others;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// A folder in a repository without a slash at its ends. It cannot lead out of there.
pub fn folder_in(path: &str) -> Option<String> {
    let path = clean(&format!("/{path}"));
    let path = path.trim_matches('/');
    (!path.is_empty()).then(|| path.into())
}

/// What the page of a server is about.
struct Page {
    repository: String,
    branch: Option<String>,
    folder: Option<String>,
    proposal: Option<(String, String)>,
}

impl Page {
    fn new(repository: &str) -> Page {
        Page { repository: repository.into(), branch: None, folder: None, proposal: None }
    }

    fn read(host: &str, path: &str) -> Page {
        // GitLab, where projects can be in groups of any depth.
        if let Some((repository, page)) = path.split_once("/-/") {
            let page: Vec<&str> = page.split('/').collect();
            return Page::new(repository).with(&page, "merge_requests", "merge-requests");
        }
        let parts: Vec<&str> = path.split('/').collect();
        match &parts[..] {
            [owner, name, page @ ..] if ["github.com", "www.github.com"].contains(&host) => {
                Page::new(&format!("{owner}/{name}")).with(page, "pull", "pull")
            }
            _ => Page::new(path),
        }
    }

    /// `proposals` is what the page calls them, and `place` where the server keeps them for Git.
    fn with(mut self, page: &[&str], proposals: &str, place: &str) -> Page {
        match page {
            // Next to a branch with this name, Git allows none that goes on after it with a slash.
            ["tree", branch @ ("main" | "master"), folder @ ..] => {
                self.branch = Some((*branch).into());
                self.folder = Some(decode(&folder.join("/")));
            }
            ["tree", branch @ ..] => self.branch = Some(decode(&branch.join("/"))),
            ["blob", branch, ..] => self.branch = Some(decode(branch)),
            [kind, number, ..] if *kind == proposals && number.parse::<u32>().is_ok() => {
                let name = format!("{}-{number}", place.trim_end_matches('s'));
                self.proposal = Some((format!("refs/{place}/{number}/head"), name));
            }
            _ => {}
        }
        self
    }
}

/// Why Git could not clone something.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trouble {
    pub reason: Option<Reason>,
    /// What Git says about it.
    pub text: String,
}

const NO_NETWORK: [&str; 9] = [
    "Could not resolve host",
    "Failed to connect",
    "Couldn't connect",
    "Connection refused",
    "Connection timed out",
    "Connection reset",
    "Network is unreachable",
    "No route to host",
    "Empty reply from server",
];

const NO_BRANCH: [&str; 2] = ["Remote branch", "couldn't find remote ref"];

const NO_LOGIN: [&str; 9] = [
    "Authentication failed",
    "could not read Username",
    "could not read Password",
    "Repository not found",
    "' not found",
    "returned error: 401",
    "returned error: 403",
    "Permission denied",
    "Could not read from remote repository",
];

impl Trouble {
    pub fn read(output: &str) -> Trouble {
        let kinds = [
            (&NO_NETWORK[..], Reason::Network),
            (&NO_BRANCH[..], Reason::Branch),
            (&NO_LOGIN[..], Reason::Login),
        ];
        let has = |parts: &[&str]| parts.iter().any(|part| output.contains(part));
        let reason = kinds.into_iter().find(|(parts, _)| has(parts)).map(|(_, reason)| reason);
        let mut lines = output.lines().map(str::trim).filter(|line| !line.is_empty());
        let mut ends = lines.clone().filter_map(|line| line.strip_prefix("fatal: "));
        let text = ends.next_back().or(lines.next_back()).unwrap_or("it has said nothing");
        Trouble { reason, text: text.into() }
    }
}

/// How much of the time each part of a clone takes, in percent, about. The last ones are only there
/// for large repositories.
const PARTS: [(&str, u64); 3] =
    [("Receiving objects", 80), ("Resolving deltas", 10), ("Updating files", 10)];

/// How far a clone is, in percent, from a line such as `Receiving objects:  45% (123/271)`.
pub fn progress(line: &str) -> Option<u64> {
    let (part, rest) = line.trim().split_once(':')?;
    let percent: u64 = rest.trim_start().split('%').next()?.parse().ok()?;
    let index = PARTS.iter().position(|(name, _)| *name == part)?;
    let before: u64 = PARTS[..index].iter().map(|(_, share)| share).sum();
    Some(before + PARTS[index].1 * percent.min(100) / 100)
}

/// Git asks nobody, because nobody would answer.
const SETTINGS: [&str; 4] = [
    "GIT_TERMINAL_PROMPT=0",
    "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new",
    "LC_ALL=C",
    "HOME=/tmp",
];

/// Takes the login from the variables of this one program.
const LOGIN: &str = "credential.helper=!f() { test \"$1\" = get && printf \
                     'username=%s\\npassword=%s\\n' \"$GIT_USERNAME\" \"$GIT_PASSWORD\"; }; f";

/// What a clone is like in the end.
pub enum Cloned {
    /// These submodules are missing, with the reasons.
    Without(Vec<(String, Trouble)>),
    Failed(Trouble),
}

/// Clones a repository into the folder of the helper. `show` gets each line of the output.
///
/// Submodules come one by one after that. They can be somewhere else, where the person may not read, or
/// does not want to: a stranger has chosen them. The project is still worth opening without one.
pub async fn clone(
    helper: &Helper,
    address: &Address,
    login: Option<&Login>,
    mut show: impl FnMut(Line),
) -> Result<Cloned> {
    let mut variables: Vec<String> = SETTINGS.map(String::from).to_vec();
    if let Some(login) = login {
        variables.push(format!("GIT_USERNAME={}", login.username));
        variables.push(format!("GIT_PASSWORD={}", login.password));
    }
    let settings: Vec<&str> = login.map(|_| ["-c", LOGIN]).into_iter().flatten().collect();
    let git = |command: &[&str]| -> Vec<String> {
        [&["git"], &settings[..], command].concat().into_iter().map(String::from).collect()
    };
    let mut clone = vec!["clone", "--progress"];
    if let Some(branch) = &address.branch {
        clone.extend(["--branch", branch]);
    }
    clone.extend(["--", &address.url, "."]);
    let mut commands = vec![clone];
    let proposal = address.proposal.as_ref();
    let wanted = proposal.map(|(place, name)| (format!("{place}:{name}"), name));
    if let Some((wanted, name)) = &wanted {
        commands.push(vec!["fetch", "--progress", "origin", wanted]);
        commands.push(vec!["switch", name]);
    }
    for command in commands {
        let end = helper.run(&git(&command), &variables, &mut show).await?;
        if end.code != 0 {
            return Ok(Cloned::Failed(Trouble::read(&end.errors)));
        }
    }
    if let Some(folder) = &address.folder {
        let is_folder = ["test", "-d", folder].map(String::from);
        if helper.run(&is_folder, &[], &mut |_| {}).await?.code != 0 {
            let text = format!("There is no folder {folder} in {}", address.for_people());
            return Ok(Cloned::Failed(Trouble { reason: Some(Reason::Branch), text }));
        }
    }
    let mut folders = Vec::new();
    // Without submodules, this file is not there, and Git only says that with its exit code.
    let list = git(&["config", "--file", ".gitmodules", "--get-regexp", r"^submodule\..*\.path$"]);
    helper.run(&list, &variables, &mut |line| folders.extend(folder_of_submodule(&line))).await?;
    let mut missing = Vec::new();
    for folder in folders {
        let update = ["submodule", "update", "--init", "--recursive", "--progress", "--", &folder];
        let end = helper.run(&git(&update), &variables, &mut show).await?;
        if end.code != 0 {
            missing.push((folder, Trouble::read(&end.errors)));
        }
    }
    Ok(Cloned::Without(missing))
}

/// `submodule.NAME.path FOLDER`. Both can have spaces.
fn folder_of_submodule(line: &Line) -> Option<String> {
    let text = line.text.trim_end_matches(['\r', '\n']);
    let (_, folder) = text.strip_prefix("submodule.")?.split_once(".path ")?;
    (!line.is_error && !line.is_temporary).then(|| folder.into())
}

/// What is in a folder with these files: `.git/HEAD` and `.git/config`.
pub fn repository(head: &str, config: &str) -> Repository {
    let branch = head.trim().strip_prefix("ref: refs/heads/").map(String::from);
    let mut is_origin = false;
    let mut address = None;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            is_origin = line.starts_with("[remote \"origin\"]");
        } else if let Some((key, value)) = line.split_once('=')
            && is_origin
            && key.trim().eq_ignore_ascii_case("url")
            && address.is_none()
        {
            address = Some(without_password(value.trim()));
        }
    }
    Repository { address, branch }
}

/// People put tokens into addresses, and nobody else has to see them.
fn without_password(address: &str) -> String {
    let Some((protocol, rest)) = address.split_once("://") else { return address.into() };
    let (server, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    match server.rsplit_once('@') {
        Some((_, host)) if protocol.starts_with("http") => format!("{protocol}://{host}{path}"),
        Some((user, host)) if user.contains(':') => {
            let user = user.split(':').next().unwrap_or(user);
            format!("{protocol}://{user}@{host}{path}")
        }
        _ => address.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_a_folder_in_an_address() {
        let choices = |text: &str| -> Vec<String> {
            let choices = Address::read(text).unwrap().choices().into_iter();
            let text = |it: Option<String>| it.unwrap_or("-".into());
            choices.map(|it| format!("{} {}", text(it.branch), text(it.folder))).collect()
        };
        for (page, expected) in [
            ("tree/master/web/api/", &["master web/api"][..]),
            ("tree/main", &["main -"]),
            ("tree/fix/cart/web", &["fix/cart/web -", "fix/cart web", "fix cart/web"]),
            ("tree/main/a%20b/../../..", &["main -"]),
        ] {
            assert_eq!(choices(&format!("github.com/acme/shop/{page}")), expected, "{page}");
        }
    }

    #[test]
    fn reads_addresses() {
        for (text, url, people, host) in [
            (
                "https://github.com/acme/shop",
                "https://github.com/acme/shop",
                "github.com/acme/shop",
                "github.com",
            ),
            (
                " https://github.com/acme/shop.git ",
                "https://github.com/acme/shop.git",
                "github.com/acme/shop",
                "github.com",
            ),
            (
                "github.com/acme/shop/",
                "https://github.com/acme/shop",
                "github.com/acme/shop",
                "github.com",
            ),
            ("acme/shop", "https://github.com/acme/shop", "github.com/acme/shop", "github.com"),
            (
                "git@github.com:acme/shop.git",
                "git@github.com:acme/shop.git",
                "github.com/acme/shop",
                "github.com",
            ),
            ("example.com:shop.git", "example.com:shop.git", "example.com/shop", "example.com"),
            (
                "ssh://git@example.com:2222/shop.git",
                "ssh://git@example.com:2222/shop.git",
                "example.com:2222/shop",
                "example.com:2222",
            ),
            (
                "localhost:3000/me/shop",
                "http://localhost:3000/me/shop",
                "localhost:3000/me/shop",
                "localhost:3000",
            ),
            ("10.0.0.5/shop.git", "http://10.0.0.5/shop.git", "10.0.0.5/shop", "10.0.0.5"),
            (
                "example.com:8443/shop",
                "https://example.com:8443/shop",
                "example.com:8443/shop",
                "example.com:8443",
            ),
            (
                "https://gitlab.com/group/sub/shop?tab=readme#start",
                "https://gitlab.com/group/sub/shop",
                "gitlab.com/group/sub/shop",
                "gitlab.com",
            ),
        ] {
            let address = Address::read(text).unwrap_or_else(|error| panic!("{text}: {error}"));
            assert_eq!((&*address.url, &*address.for_people()), (url, people), "{text}");
            assert_eq!(address.host(), host, "{text}");
            assert_eq!((address.branch, address.login), (None, None), "{text}");
        }
        for text in [
            "",
            "shop",
            "--upload-pack=touch /tmp/x",
            "-x/y",
            "https://github.com",
            "https:///acme/shop",
            "file:///etc",
            "ext::sh -c whoami",
            "ext::sh",
            "/home/me/shop",
            "a b/c",
            "git@github.com:",
        ] {
            assert!(Address::read(text).is_err(), "{text}");
        }
    }

    #[test]
    fn reads_addresses_of_pages() {
        let read = |text: &str| Address::read(text).unwrap();
        for (text, url, branch) in [
            ("https://github.com/acme/shop/tree/main", "https://github.com/acme/shop", "main"),
            ("github.com/acme/shop/tree/fix/cart", "https://github.com/acme/shop", "fix/cart"),
            ("github.com/acme/shop/blob/v2/README.md", "https://github.com/acme/shop", "v2"),
            ("https://gitlab.com/a/b/c/-/tree/dev%23", "https://gitlab.com/a/b/c", "dev#"),
        ] {
            let address = read(text);
            assert_eq!((&*address.url, address.branch.as_deref()), (url, Some(branch)), "{text}");
        }
        let issue = read("https://github.com/acme/shop/issues/4");
        assert_eq!(issue.url, "https://github.com/acme/shop");
        let proposal = |text: &str| read(text).proposal.unwrap();
        assert_eq!(
            proposal("https://github.com/acme/shop/pull/12/files"),
            ("refs/pull/12/head".into(), "pull-12".into())
        );
        assert_eq!(
            proposal("https://gitlab.com/a/b/-/merge_requests/7"),
            ("refs/merge-requests/7/head".into(), "merge-request-7".into())
        );
    }

    #[test]
    fn keeps_passwords_out_of_addresses() {
        let address = Address::read("https://me%40acme.com:to%2Fken@example.com/shop").unwrap();
        assert_eq!(address.url, "https://example.com/shop");
        let login = Login { username: "me@acme.com".into(), password: "to/ken".into() };
        assert_eq!(address.login, Some(login));

        let config = "[core]\n\tbare = false\n[remote \"other\"]\n\turl = https://no.example/a\n\
                      [remote \"origin\"]\n\turl = https://me:secret@example.com/a.git\n\
                      \tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch \"main\"]\n";
        let found = repository("ref: refs/heads/fix/cart\n", config);
        assert_eq!(found.address.as_deref(), Some("https://example.com/a.git"));
        assert_eq!(found.branch.as_deref(), Some("fix/cart"));
        assert_eq!(repository("8f3c21\n", ""), Repository::default());
        assert_eq!(without_password("ssh://git:x@example.com/a"), "ssh://git@example.com/a");
        assert_eq!(without_password("git@github.com:acme/shop"), "git@github.com:acme/shop");
    }

    #[test]
    fn says_why_git_has_failed() {
        for (output, reason, text) in [
            (
                "Cloning into '.'...\nfatal: could not read Username for 'https://github.com': \
                 terminal prompts disabled\n",
                Some(Reason::Login),
                "could not read Username for 'https://github.com': terminal prompts disabled",
            ),
            (
                "remote: Repository not found.\nfatal: repository 'https://a.b/c/' not found\n",
                Some(Reason::Login),
                "repository 'https://a.b/c/' not found",
            ),
            (
                "fatal: Remote branch dev not found in upstream origin\n",
                Some(Reason::Branch),
                "Remote branch dev not found in upstream origin",
            ),
            (
                "fatal: unable to access 'https://a.b/c/': Could not resolve host: a.b\n",
                Some(Reason::Network),
                "unable to access 'https://a.b/c/': Could not resolve host: a.b",
            ),
            ("error: 300 bytes of body are still expected\nfatal: early EOF\n", None, "early EOF"),
            ("", None, "it has said nothing"),
        ] {
            assert_eq!(Trouble::read(output), Trouble { reason, text: text.into() }, "{output}");
        }
    }

    #[test]
    fn knows_how_far_a_clone_is() {
        for (line, percent) in [
            ("remote: Counting objects: 100% (12/12), done.", None),
            ("Receiving objects:   0% (1/1234)", Some(0)),
            ("Receiving objects:  50% (617/1234), 1.20 MiB | 2.10 MiB/s", Some(40)),
            ("Resolving deltas: 100% (300/300), done.", Some(90)),
            ("Updating files:  50% (10/20)", Some(95)),
            ("Cloning into '.'...", None),
        ] {
            assert_eq!(progress(line), percent, "{line}");
        }
    }
}
