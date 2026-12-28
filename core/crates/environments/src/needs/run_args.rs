//! `runArgs` of `devcontainer.json`: options of `docker run`. Most of them say the same as a field of that
//! file or as a word of Compose, and everything after this only knows those.

use serde_json::{Map, Value, json};

enum Means {
    /// This field of `devcontainer.json`.
    Field(&'static str),
    /// The same for a field that is a list, because the option can come several times.
    Fields(&'static str),
    /// A word of Compose.
    Word(&'static str),
    Words(&'static str),
    Variable,
    Volume,
    Mount,
    Limit,
    /// A file with variables.
    File,
    /// Cauldron has it without this, or it changes nothing for whoever works in the container.
    Nothing,
}

use Means::{Field, Fields, File, Limit, Mount, Nothing, Variable, Volume, Word, Words};

/// The name, its letter, and what it means. Cauldron leaves out all others. Mostly they are about the
/// PC, which a container in a browser cannot reach.
const OPTIONS: [(&str, char, Means); 43] = [
    ("add-host", ' ', Words("extra_hosts")),
    ("cap-add", ' ', Fields("capAdd")),
    ("cap-drop", ' ', Words("cap_drop")),
    ("cpu-period", ' ', Word("cpu_period")),
    ("cpu-quota", ' ', Word("cpu_quota")),
    ("cpu-shares", 'c', Word("cpu_shares")),
    ("cpus", ' ', Word("cpus")),
    ("cpuset-cpus", ' ', Word("cpuset")),
    ("detach", 'd', Nothing),
    ("dns-opt", ' ', Words("dns_opt")),
    ("dns-option", ' ', Words("dns_opt")),
    ("dns-search", ' ', Words("dns_search")),
    ("domainname", ' ', Word("domainname")),
    ("env", 'e', Variable),
    ("env-file", ' ', File),
    ("expose", ' ', Nothing),
    ("group-add", ' ', Words("group_add")),
    ("hostname", 'h', Word("hostname")),
    ("init", ' ', Nothing),
    ("interactive", 'i', Nothing),
    ("label", 'l', Words("labels")),
    ("memory", 'm', Word("mem_limit")),
    ("memory-reservation", ' ', Word("mem_reservation")),
    ("memory-swap", ' ', Word("memswap_limit")),
    ("mount", ' ', Mount),
    ("name", ' ', Nothing),
    ("pids-limit", ' ', Word("pids_limit")),
    ("platform", ' ', Word("platform")),
    ("privileged", ' ', Field("privileged")),
    ("publish", 'p', Nothing),
    ("publish-all", 'P', Nothing),
    ("read-only", ' ', Word("read_only")),
    ("restart", ' ', Nothing),
    ("rm", ' ', Nothing),
    ("security-opt", ' ', Fields("securityOpt")),
    ("shm-size", ' ', Word("shm_size")),
    ("sysctl", ' ', Words("sysctls")),
    ("tmpfs", ' ', Words("tmpfs")),
    ("tty", 't', Nothing),
    ("ulimit", ' ', Limit),
    ("user", 'u', Field("containerUser")),
    ("volume", 'v', Volume),
    ("workdir", 'w', Nothing),
];

/// All others have a value.
const SWITCHES: [&str; 13] = [
    "detach",
    "disable-content-trust",
    "init",
    "interactive",
    "no-healthcheck",
    "oom-kill-disable",
    "privileged",
    "publish-all",
    "quiet",
    "read-only",
    "rm",
    "tty",
    "use-api-socket",
];

/// What the options say.
#[derive(Default)]
pub struct Found {
    /// In the words of `devcontainer.json`.
    pub fields: Map<String, Value>,
    /// In those of Compose.
    pub words: Map<String, Value>,
    pub left_out: Vec<String>,
}

/// Docker's command line runs in the folder of the project.
pub fn read(args: &[String]) -> Found {
    let mut found = Found::default();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let (mut name, mut value) = match arg.split_once('=') {
            Some((name, value)) if arg.starts_with("--") => (name[2..].into(), Some(value.into())),
            _ if arg.starts_with("--") => (arg[2..].to_string(), None),
            _ => (String::new(), None),
        };
        // `-it`, `-eA=b` or `-e A=b`
        let mut letters = arg.strip_prefix('-').unwrap_or_default();
        while name.is_empty() {
            let Some(letter) = letters.chars().next() else { break };
            letters = &letters[letter.len_utf8()..];
            let long = OPTIONS.iter().find(|(_, short, _)| *short == letter && letter != ' ');
            name = long.map_or(letter.to_string(), |(long, ..)| (*long).to_string());
            if SWITCHES.contains(&&*name) && !letters.is_empty() {
                name.clear();
            } else if !letters.is_empty() {
                value = Some(letters.strip_prefix('=').unwrap_or(letters).to_string());
            }
        }
        if name.is_empty() {
            found.left_out.push(format!("runArgs {arg}"));
            continue;
        }
        if value.is_none() && !SWITCHES.contains(&&*name) {
            value = rest.next().cloned();
        }
        found.add(&name, value);
    }
    found
}

impl Found {
    fn add(&mut self, name: &str, value: Option<String>) {
        let option = OPTIONS.iter().find(|(other, ..)| *other == name);
        let text = value.clone().unwrap_or_default();
        let field = match &value {
            Some(value) if !SWITCHES.contains(&name) => Value::from(value.clone()),
            value => (value.as_deref() != Some("false")).into(),
        };
        let has_worked = match option.map(|(.., means)| means) {
            Some(Nothing) => Some(()),
            Some(Field(name)) => Some(_ = self.fields.insert((*name).into(), field)),
            Some(Word(name)) => Some(_ = self.words.insert((*name).into(), field)),
            Some(Fields(name)) => push(&mut self.fields, name, field),
            Some(Words(name)) => push(&mut self.words, name, field),
            Some(File) => push(&mut self.words, "env_file", field),
            Some(Mount) => push(&mut self.fields, "mounts", field),
            Some(Volume) => self.volume(&text),
            Some(Variable) => {
                // Without a value, it is that of the PC.
                let (name, value) = match text.split_once('=') {
                    Some((name, value)) => (name, value.to_string()),
                    None => (&*text, format!("${{localEnv:{text}}}")),
                };
                put(&mut self.fields, "containerEnv", name, value.into())
            }
            Some(Limit) => text.split_once('=').and_then(|(name, value)| {
                let (soft, hard) = value.split_once(':').unwrap_or((value, value));
                let (soft, hard) = (soft.parse::<i64>().ok()?, hard.parse::<i64>().ok()?);
                put(&mut self.words, "ulimits", name, json!({ "soft": soft, "hard": hard }))
            }),
            None => None,
        };
        if has_worked.is_none() {
            let text = format!("runArgs --{name} {text}");
            self.left_out.push(text.trim_end().into());
        }
    }

    /// `SOURCE:TARGET:OPTIONS`. With only a target, the volume goes with the container, as all of its
    /// files do.
    fn volume(&mut self, text: &str) -> Option<()> {
        // There is one in `${localEnv:HOME}/.aws`, too.
        let mut is_inside = false;
        let mut parts = text.split(|letter| {
            is_inside = letter == '{' || (is_inside && letter != '}');
            letter == ':' && !is_inside
        });
        let (source, Some(target)) = (parts.next()?, parts.next()) else { return Some(()) };
        let options = parts.next().unwrap_or_default();
        let kind = if source.contains(['/', '$', '~', '.']) { "bind" } else { "volume" };
        let source = match source.strip_prefix('.') {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => {
                format!("${{localWorkspaceFolder}}{rest}")
            }
            _ => source.into(),
        };
        let mut mount = json!({ "type": kind, "source": source, "target": target });
        if options.split(',').any(|option| option == "ro") {
            mount["readonly"] = true.into();
        }
        push(&mut self.fields, "mounts", mount)
    }
}

fn push(fields: &mut Map<String, Value>, name: &str, value: Value) -> Option<()> {
    let list = fields.entry(name).or_insert_with(|| json!([]));
    list.as_array_mut().map(|list| list.push(value))
}

fn put(fields: &mut Map<String, Value>, name: &str, key: &str, value: Value) -> Option<()> {
    let all = fields.entry(name).or_insert_with(|| json!({}));
    all.as_object_mut().map(|all| _ = all.insert(key.into(), value))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(args: &str) -> Found {
        read(&args.split('|').map(String::from).collect::<Vec<_>>())
    }

    #[test]
    fn knows_every_way_to_write_an_option() {
        for args in
            ["-e|A=b=c", "-eA=b=c", "--env|A=b=c", "--env=A=b=c", "-ite|A=b=c", "-itdeA=b=c"]
        {
            let found = found(args);
            assert_eq!(
                Value::Object(found.fields),
                json!({ "containerEnv": { "A": "b=c" } }),
                "{args}"
            );
            assert!(found.words.is_empty() && found.left_out.is_empty(), "{args}");
        }
    }

    #[test]
    fn says_it_in_other_words() {
        let all = "--cap-add=SYS_PTRACE|--security-opt|seccomp=unconfined|--init|--name|web|-u|me\
                   |--privileged|-e|TOKEN|-v|go:/go|-v=.:/src:Z|--volume=/dev:/dev|-v|/tmp/x\
                   |--mount|type=tmpfs,target=/t|--memory=12g|--read-only|--sysctl|a.b=1|--sysctl=a.c=2\
                   |--ulimit|memlock=-1|--ulimit=nofile=5:9|--env-file|.env|--add-host=db:127.0.0.1";
        let found = found(all);
        assert_eq!(
            Value::Object(found.fields),
            json!({
                "capAdd": ["SYS_PTRACE"],
                "securityOpt": ["seccomp=unconfined"],
                "containerUser": "me",
                "privileged": true,
                "containerEnv": { "TOKEN": "${localEnv:TOKEN}" },
                "mounts": [
                    { "type": "volume", "source": "go", "target": "/go" },
                    { "type": "bind", "source": "${localWorkspaceFolder}", "target": "/src" },
                    { "type": "bind", "source": "/dev", "target": "/dev" },
                    "type=tmpfs,target=/t",
                ],
            })
        );
        assert_eq!(
            Value::Object(found.words),
            json!({
                "mem_limit": "12g",
                "read_only": true,
                "sysctls": ["a.b=1", "a.c=2"],
                "ulimits": { "memlock": { "soft": -1, "hard": -1 }, "nofile": { "soft": 5, "hard": 9 } },
                "env_file": [".env"],
                "extra_hosts": ["db:127.0.0.1"],
            })
        );
        assert!(found.left_out.is_empty());
    }

    #[test]
    fn names_what_it_leaves_out() {
        let found = found(
            "--gpus|all|--net=host|--device|/dev/kvm|-z|1|web|--ulimit|x|--oom-kill-disable|--init",
        );
        let expected = [
            "--gpus all",
            "--net host",
            "--device /dev/kvm",
            "--z 1",
            "web",
            "--ulimit x",
            "--oom-kill-disable",
        ];
        assert_eq!(found.left_out, expected.map(|text| format!("runArgs {text}")));
    }
}
