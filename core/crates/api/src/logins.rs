//! Logins and secrets: the requests below `/cauldron/v1/logins`, and their answers.
//!
//! They belong to the person, and not to a project. No answer has a secret in it. A project gets to
//! use one after somebody has allowed it, see [`Question`]. `docs/logins.md` has the rules.
//!
//! The names of fields are in camel case, and times are milliseconds since 1970.

use crate::access::State;
use crate::environments::{Need, NeedKind};
use serde::{Deserialize, Serialize};

/// The home folder of Cauldron's own files.
pub const HOME: &str = "/root";

/// `GET logins`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Logins {
    pub logins: Vec<Login>,
    pub lock: Lock,
    /// What opens them, unless they open by themselves.
    pub protection: Option<Protection>,
    /// What programs have not got since the engine has started, the newest first.
    pub refusals: Vec<Refusal>,
}

/// Somebody has said no.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub time: u64,
    pub asker: Asker,
    pub wants: Want,
    /// After three in a row, a project gets the same answer without a question, until somebody
    /// takes that back with `DELETE logins/refusals/PROJECT`.
    pub is_quiet: bool,
}

/// Whether the secrets can be used right now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Lock {
    /// They have no lock of their own.
    #[default]
    None,
    /// Somebody has opened them since the engine has started.
    Open,
    /// They wait for the key. The list is empty until then.
    Closed,
    /// The key that opens them is gone, for example because somebody has deleted data in the browser.
    /// Nobody can read them any more. The list is empty, and starts again with the next one.
    Lost,
}

/// How the page gets the key of the lock. The engine only keeps this, and never sees a password.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Protection {
    pub kind: ProtectionKind,
    /// In base64, for a password or a passkey.
    #[serde(default)]
    pub salt: String,
    /// How often a password was hashed.
    #[serde(default)]
    pub rounds: u32,
    /// The ID of the passkey, in base64.
    #[serde(default)]
    pub credential: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ProtectionKind {
    /// The browser keeps the key, where it encrypts it with one of the system. Nobody is asked.
    Browser,
    Password,
    Passkey,
}

/// `PUT logins/protection`: from now on, this opens them. Without a protection, they have no lock.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Protect {
    pub protection: Option<Protection>,
    /// 32 bytes in base64.
    #[serde(default)]
    pub key: String,
}

/// `POST logins/unlock`
#[derive(Deserialize)]
pub struct Unlock {
    pub key: String,
}

/// Something that belongs to the person, without its secret.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Login {
    pub id: String,
    pub kind: Kind,
    /// The server, for `git` and `registry`: `github.com`, `docker.io`. With the port if it is an
    /// unusual one, and with `http://` if the way to it is not encrypted.
    pub site: Option<String>,
    /// A token that only opens this repository of the server: `acme/shop`.
    pub repository: Option<String>,
    /// The account at the server, the name of a key or of a variable, or the path of a file.
    pub name: String,
    /// The public half of an SSH key.
    pub key: Option<PublicKey>,
    /// Without a secret, it is only a setting. All projects have it, and nobody is asked.
    pub is_secret: bool,
    /// Of a variable that is only a setting.
    pub value: Option<String>,
    pub created: u64,
    /// The program that has signed in. Not there if somebody has added it by hand.
    pub created_by: Option<Asker>,
    pub permissions: Vec<Permission>,
    /// The last time.
    pub used: Option<Use>,
}

#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    /// A name and a password or token, for Git over HTTPS.
    #[default]
    Git,
    /// The same for a registry of images.
    Registry,
    /// A key for SSH, and for signing commits.
    Ssh,
    Variable,
    /// A file or folder of the host, such as `/root/.aws`.
    File,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PublicKey {
    /// As in `id_ed25519.pub`. A server needs this.
    pub text: String,
    /// `SHA256:...`, as `ssh-keygen -l` shows it.
    pub fingerprint: String,
}

/// What a project may do without a question.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Permission {
    pub project: Project,
    /// Only there: a repository for Git and images (`github.com/acme/shop`), and for SSH a server
    /// (`github.com`), the fingerprint of its key, or `sign:git` for signing commits. Without it, it
    /// is allowed everywhere: variables and files have no place, and whoever has signed in in this
    /// project has had the login itself.
    pub at: Option<String>,
    /// Also `git push` and `docker push`.
    pub may_write: bool,
    /// The project may have the secret itself. Without this, Cauldron only signs in for it.
    pub gives: bool,
    pub since: u64,
    pub used: Option<Use>,
}

/// A dev environment with everything that belongs to it.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Project {
    /// The name can come back: somebody removes `shop`, and makes another one from the repository
    /// of a stranger. The ID does not.
    pub id: String,
    pub name: String,
}

/// Which program it was. The engine finds this out itself, with the kernel: a program cannot claim
/// to be in another project. But every program chooses its own command line.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Asker {
    pub project: Option<Project>,
    /// The name of the container: `shop-dev`.
    pub container: String,
    /// As somebody would type it, without the options before the subcommand: `git push`.
    pub command: String,
    /// The command that has started it, if it was a program: `npm run release`.
    pub started_by: Option<String>,
    /// The agent that has started it: `Claude Code`.
    pub agent: Option<String>,
    /// See [`crate::access::AskToAct`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Use {
    pub time: u64,
    pub asker: Asker,
    /// As in [`Permission::at`].
    pub at: Option<String>,
}

/// `GET logins/questions`: a program waits until somebody has answered this.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    pub since: u64,
    pub asker: Asker,
    pub wants: Want,
    /// Those that fit, the best one first. Without any, somebody has to sign in.
    pub logins: Vec<Login>,
    /// The server does not accept the first one any more.
    pub is_refused: bool,
    /// How many more of the same project come after this one.
    pub behind: usize,
}

/// What somebody would allow.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum Want {
    Git {
        /// As in [`Login::site`].
        site: String,
        repository: String,
        /// The whole address, for example `https://github.com/acme/shop.git`.
        address: String,
        write: bool,
        /// The program gets the token itself. Otherwise, Cauldron signs in, and nothing in the
        /// container sees it.
        gives: bool,
        /// The account in the address.
        account: Option<String>,
        /// What the server calls itself: `GitLab`, `Gitea`.
        realm: Option<String>,
    },
    Registry {
        site: String,
        repository: String,
        write: bool,
    },
    Ssh {
        /// Not there if nobody knows whose key the server has shown.
        site: Option<String>,
        /// The fingerprint of this key. Without one, the program has not said where it signs in,
        /// and nobody can find out.
        server_key: Option<String>,
        /// Who it wants to be there: `git`.
        account: Option<String>,
        /// It signs a file or a commit, and does not sign in.
        is_signature: bool,
    },
    Variable {
        name: String,
    },
    File {
        path: String,
        write: bool,
        /// It has the login of this program: `Claude Code`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        program: Option<String>,
    },
    /// What the file `.cauldron` of a project says that it needs, as far as it does not have it yet.
    /// The project can start when somebody has answered.
    Needs {
        needs: Vec<Needed>,
        /// Stays the same when a change in the project's files replaces an open question.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        form: Option<String>,
    },
    /// An agent wants to change something about a container of the project, see
    /// [`crate::access::AskToAct`]. Or a program does, through Docker's socket.
    Act {
        act: Act,
        /// The name of the container, or the image that a new one comes from.
        what: String,
        /// For [`Act::Run`] and [`Act::Create`], as somebody would type it. If it comes from the
        /// socket, it is there for all of them.
        command: Option<String>,
        /// The request has come through Docker's socket. "Always" is for the socket then.
        #[serde(default)]
        is_socket: bool,
    },
    /// Something in the page wants to allow the project more, with [`crate::access::Change`]. It can be
    /// an extension that the project brings along, so the person has to say that they want it.
    Access {
        /// That of the [`crate::access::Line`], and what is in it.
        id: String,
        what: String,
        covers: Option<String>,
        state: State,
    },
    /// A program wants something that belongs to another project. Whoever may use one thing of it may
    /// use all of it, so there is no answer for the thing alone.
    Project {
        project: Project,
        /// What it was. It is only there for people: whoever asks for two things gets one question.
        thing: Thing,
    },
    /// Something needs the logins, and they are locked. This is not about a project, and there is no
    /// answer but no: `POST logins/unlock` opens them for everybody.
    Unlock {
        by: Protection,
    },
    /// Something else, in the words of the program: the passphrase of a key, for example. It can say
    /// anything, also what is not true, and gets what somebody types.
    Text {
        text: String,
        prompt: Prompt,
    },
}

/// For [`Want::Project`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thing {
    pub kind: ThingKind,
    /// As the program has said it. For a port, its number.
    pub name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThingKind {
    Container,
    Network,
    Volume,
    /// One that the other project has open on this PC.
    Port,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Act {
    Create,
    Start,
    Stop,
    Restart,
    Remove,
    /// Runs a command in it.
    Run,
    /// Something else, only through the socket. The command says it, and `what` is empty.
    Other,
}

/// A part of [`Want::Needs`].
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Needed {
    pub need: Need,
    /// Variables with this name that the person has, the best one first. They say which projects use
    /// them: two projects can mean something else with the same name.
    pub offers: Vec<Login>,
}

/// The words are those of SSH, in `SSH_ASKPASS_PROMPT`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Prompt {
    /// Somebody types something.
    #[default]
    Text,
    /// Yes or no.
    Confirm,
    /// Nobody has to answer this. It goes away when the program goes on.
    None,
}

/// `POST logins/questions/ID`
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Answer {
    pub allow: Allow,
    /// Which one, by its ID. Without it, the first one of the question.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    /// A new one, which stays in the list. `git` and `registry` can have this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<SignIn>,
    /// For [`Want::Text`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// For [`Want::Needs`]: what the project gets. It has to do without the rest.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub needs: Vec<Give>,
}

/// One thing for a project that needs it.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Give {
    pub kind: NeedKind,
    pub name: String,
    /// The value of a variable. It stays in the list, and only this project gets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Or one of the offers, by its ID. A file needs neither, but it has to be there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
}

/// This label of a container has the files that it gets as soon as its project may have them, as JSON:
/// a list of [`GivenFile`].
pub const GIVEN_FILES: &str = "cauldron.files";

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct GivenFile {
    /// `~/.aws`
    pub name: String,
    /// Where the container has it. `~` is the home folder of its user. Without this, it has the same
    /// name there.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    pub write: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Allow {
    /// From now on, also for other commands.
    Project,
    /// For this command, until it ends.
    Once,
    #[default]
    No,
}

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SignIn {
    pub account: String,
    pub secret: String,
    /// The token only opens this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
}

/// `POST logins/programs/ID`: somebody is about to start this program in a container.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct StartProgram {
    /// Whoever asks from a container always means that one.
    pub container: String,
}

/// Where the program finds its login.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "login")]
pub enum ProgramLogin {
    /// It is the one of all projects. If there is none yet, it gets there when somebody signs in.
    Shared,
    /// This container has its own, or gets one.
    Own,
}

/// The answer to an [`Answer`]. The engine tries a new login before it goes on.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Answered {
    /// The login does not work, and the question is still open.
    pub problem: Option<Problem>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Problem {
    /// The server does not accept it.
    Refused,
    /// It is right, but it does not open this repository. Or there is none with this name: servers do
    /// not say which.
    Hidden,
}

/// `POST logins`: adds one by hand, or replaces the one with the same place and name.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Add {
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    pub name: String,
    /// The password, the value, or a private key as in `id_ed25519`. A key for SSH without one is
    /// made here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    /// For a private key with a password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passphrase: Option<String>,
    /// Only for variables: this is a setting.
    #[serde(default)]
    pub is_public: bool,
}

/// `POST logins/variables`: the contents of a `.env` file.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AddVariables {
    pub text: String,
}

/// `POST logins/ID/allow`, and `POST logins/ID/forbid` with `project` and `at` only.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    /// The ID.
    pub project: String,
    /// As in [`Permission::at`]. To forbid without it means everywhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(default)]
    pub may_write: bool,
    #[serde(default)]
    pub gives: bool,
}

/// `POST logins/git`, from the credential helper in a container. The answer is text for Git.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Credential {
    /// What Git has called the helper with: `get`, `store` or `erase`.
    pub action: String,
    /// What Git has written to it.
    pub text: String,
    /// Nobody expects a question now, for example when the editor fetches on its own.
    #[serde(default)]
    pub is_silent: bool,
}

/// `POST logins/askpass`, from the program in a container that Git and SSH ask in the place of a
/// terminal. The answer is what somebody has typed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Askpass {
    pub text: String,
    #[serde(default)]
    pub prompt: Prompt,
    #[serde(default)]
    pub is_silent: bool,
}

/// Secrets do not get into a log because somebody prints a request.
macro_rules! hide {
    ($($type:ident),*) => {$(
        impl std::fmt::Debug for $type {
            fn fmt(&self, to: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                to.write_str(concat!(stringify!($type), " { .. }"))
            }
        }
    )*};
}
hide!(SignIn, Add, AddVariables, Credential, Give);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn questions_have_the_names_that_the_editor_reads() {
        let question = Question {
            id: "1".into(),
            since: 5,
            asker: Asker {
                project: Some(Project { id: "7f".into(), name: "shop".into() }),
                container: "shop-dev".into(),
                command: "git push".into(),
                started_by: None,
                agent: Some("Claude Code".into()),
                session: None,
            },
            wants: Want::Git {
                site: "github.com".into(),
                repository: "acme/shop".into(),
                address: "https://github.com/acme/shop.git".into(),
                write: true,
                gives: false,
                account: None,
                realm: Some("GitHub".into()),
            },
            logins: Vec::new(),
            is_refused: false,
            behind: 1,
        };
        let expected = json!({
            "id": "1",
            "since": 5,
            "asker": {
                "project": { "id": "7f", "name": "shop" },
                "container": "shop-dev",
                "command": "git push",
                "startedBy": null,
                "agent": "Claude Code",
            },
            "wants": {
                "kind": "git", "site": "github.com", "repository": "acme/shop",
                "address": "https://github.com/acme/shop.git", "write": true, "gives": false,
                "account": null, "realm": "GitHub",
            },
            "logins": [],
            "isRefused": false,
            "behind": 1,
        });
        assert_eq!(serde_json::to_value(&question).unwrap(), expected);
        assert_eq!(serde_json::from_value::<Question>(expected).unwrap(), question);

        let ssh = Want::Ssh { site: None, server_key: None, account: None, is_signature: true };
        let expected = json!({
            "kind": "ssh", "site": null, "serverKey": null, "account": null, "isSignature": true
        });
        assert_eq!(serde_json::to_value(ssh).unwrap(), expected);
    }

    #[test]
    fn answers_only_allow_what_they_say() {
        let read = |value| serde_json::from_value::<Answer>(value);
        assert_eq!(read(json!({ "allow": "no" })).unwrap(), Answer::default());
        assert_eq!(read(json!({ "allow": "project" })).unwrap().allow, Allow::Project);
        // Somebody has misspelled something. Then nothing is allowed.
        assert!(read(json!({})).is_err());
        assert!(read(json!({ "allow": "always" })).is_err());
        assert!(read(json!({ "allow": "once", "logins": "1" })).is_err());
    }

    #[test]
    fn secrets_are_not_printed() {
        let secret = "ghp_secret";
        let sign_in = SignIn { account: "ada".into(), secret: secret.into(), repository: None };
        let answer = Answer { sign_in: Some(sign_in), ..Answer::default() };
        let add = Add { secret: Some(secret.into()), ..Add::default() };
        let text = AddVariables { text: secret.into() };
        let git = Credential { text: secret.into(), ..Credential::default() };
        assert!(!format!("{answer:?}{add:?}{text:?}{git:?}").contains(secret));
    }
}
