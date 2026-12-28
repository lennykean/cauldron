//! Probes a container's login shell for environment variables (`userEnvProbe` in `devcontainer.json`),
//! matching `extension/container-tools/login.ts` so setup commands see what `.profile` and `.bashrc` set.
//! Secrets can be among those variables, so nothing here writes their values into logs or messages.

use crate::words;
use futures::StreamExt;
use futures::future::{Either, select};
use std::collections::BTreeMap;
use std::pin::pin;
use std::time::Duration;
use wci_api::exec::ExecOptions;
use wci_api::output::Stream;
use wci_compose::docker::{Client, Owner};

const PATIENCE: Duration = Duration::from_secs(10);
const ITS_OWN: &[&str] = &[
    "_",
    "PWD",
    "OLDPWD",
    "SHLVL",
    "HOME",
    "TERM",
    "COLORTERM",
    "XDG_RUNTIME_DIR",
    "VSCODE_RESOLVING_ENVIRONMENT",
];

/// Probes the container's login shell according to `mode` (`loginInteractiveShell`, `loginShell`,
/// `interactiveShell`, or `none`). Returns `Ok(None)` when probing is disabled or the image has no
/// matching shell, `Ok(Some(env))` with merged `NAME=value` entries on success, or `Err(warning)`
/// when startup files hang or fail.
pub async fn probe(
    docker: &Client,
    container: &str,
    folder: &str,
    mode: &str,
    project_keys: &[String],
) -> Result<Option<Vec<String>>, String> {
    if mode == "none" {
        return Ok(None);
    }
    let Ok(details) = docker.container(container).await else { return Ok(None) };
    let owner: Owner = ("container", container.into());
    let passwd = read_text(docker, &owner, "/etc/passwd").await;
    let shells = read_text(docker, &owner, "/etc/shells").await;
    let shell = shell_of(&details.config.user, &passwd, &shells);
    let mark = format!("cauldron-env-{}", docker.random_id(16));
    let script = format!("printf {mark}; /bin/cat /proc/self/environ; printf {mark}");
    let mut cmd = vec![shell.clone()];
    cmd.extend(arguments_for(&shell, mode).into_iter().map(String::from));
    cmd.push(script);
    let options = ExecOptions {
        cmd: Some(cmd),
        env: vec!["VSCODE_RESOLVING_ENVIRONMENT=1".into()],
        working_dir: folder.into(),
        attach_stdout: true,
        attach_stderr: true,
        ..ExecOptions::default()
    };
    let Ok(exec) = docker.create_exec(container, &options).await else { return Ok(None) };
    let Ok(mut output) = docker.start_exec(&exec, false).await else { return Ok(None) };

    let read = async {
        let mut stdout = Vec::new();
        while let Some(piece) = output.next().await {
            if let Ok((Stream::Stdout, data)) = piece {
                stdout.extend_from_slice(&data);
            }
        }
        stdout
    };
    let stdout = match select(pin!(read), pin!(docker.sleep(PATIENCE))).await {
        Either::Left((stdout, _)) => stdout,
        Either::Right(((), _)) => {
            let path = format!("/cauldron/v1/exec/{exec}/kill?signal=SIGKILL");
            let _ = docker.send("POST", path, BTreeMap::new(), "".into()).await;
            return Err(words::login_shell_slow(
                &shell,
                PATIENCE.as_secs(),
                start_files_of(&shell),
            ));
        }
    };
    if let Some(probed) = parse_environ(&stdout, mark.as_bytes()) {
        return Ok(Some(merge_env(&details.config.env, probed, project_keys)));
    }
    let code = docker.exec(&exec).await.ok().and_then(|info| info.exit_code);
    // 126/127 means the image does not have this shell; any other end without the marks means startup files exited.
    if matches!(code, Some(126 | 127)) {
        return Ok(None);
    }
    Err(words::login_shell_ended(&shell, start_files_of(&shell)))
}

async fn read_text(docker: &Client, owner: &Owner, path: &str) -> String {
    docker
        .file(owner, path)
        .await
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
}

fn name_of(shell: &str) -> &str {
    shell.rsplit_once('/').map_or(shell, |(_, name)| name)
}

fn shell_of(user: &str, passwd: &str, shells: &str) -> String {
    let id = user.split(':').next().filter(|one| !one.is_empty()).unwrap_or("0");
    let chosen = passwd.lines().find_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        let _pw = fields.next()?;
        let uid = fields.next()?;
        let shell = fields.nth(3)?;
        (name == id || uid == id || (id == "0" && name == "root")).then_some(shell)
    });
    if let Some(shell) = chosen
        && !shell.is_empty()
        && !matches!(name_of(shell), "sh" | "ash" | "dash" | "false" | "nologin")
    {
        return shell.into();
    }
    if shells.lines().any(|line| line.trim() == "/bin/bash") {
        "/bin/bash".into()
    } else {
        "/bin/sh".into()
    }
}

fn arguments_for(shell: &str, mode: &str) -> Vec<&'static str> {
    let is_login = mode != "interactiveShell";
    let is_interactive = mode != "loginShell";
    let name = name_of(shell);
    if matches!(name, "pwsh" | "powershell" | "pwsh-preview" | "powershell-preview") {
        return if is_login { vec!["-Login", "-Command"] } else { vec!["-Command"] };
    }
    if matches!(name, "csh" | "tcsh") {
        return vec![if is_interactive { "-ic" } else { "-c" }];
    }
    let mut args = Vec::with_capacity(3);
    if is_interactive {
        args.push("-i");
    }
    if is_login {
        args.push("-l");
    }
    args.push("-c");
    args
}

fn start_files_of(shell: &str) -> &'static str {
    match name_of(shell) {
        "bash" => "~/.bash_profile, ~/.profile or ~/.bashrc",
        "zsh" => "~/.zprofile or ~/.zshrc",
        "fish" => "~/.config/fish/config.fish",
        "sh" | "ash" | "dash" => "/etc/profile or ~/.profile",
        _ => "its start files",
    }
}

fn parse_environ(stdout: &[u8], mark: &[u8]) -> Option<BTreeMap<String, String>> {
    let start = find_bytes(stdout, mark)? + mark.len();
    let rest = &stdout[start..];
    let end = find_bytes(rest, mark)?;
    let mut vars = BTreeMap::new();
    for entry in rest[..end].split(|byte| *byte == 0) {
        let text = String::from_utf8_lossy(entry);
        if let Some((key, value)) = text.split_once('=')
            && !key.is_empty()
            && !ITS_OWN.contains(&key)
        {
            vars.insert(key.into(), value.into());
        }
    }
    Some(vars)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// Keeps shell `PATH` order while preserving container entries (such as `/usr/local/go/bin` and
/// `/opt/cauldron/bin`) that `/etc/profile` may have dropped.
fn join_paths(shell: &str, container: &str) -> String {
    let mut folders: Vec<&str> = shell.split(':').filter(|one| !one.is_empty()).collect();
    let mut next = 0;
    for folder in container.split(':').filter(|one| !one.is_empty()) {
        match folders.iter().position(|one| *one == folder) {
            None => {
                folders.insert(next, folder);
                next += 1;
            }
            Some(at) => next = at + 1,
        }
    }
    folders.join(":")
}

fn merge_env(
    container_env: &[String],
    mut probed: BTreeMap<String, String>,
    project_keys: &[String],
) -> Vec<String> {
    let container_path =
        container_env.iter().rev().find_map(|entry| entry.strip_prefix("PATH=")).unwrap_or("");
    if let Some(shell_path) = probed.get("PATH").cloned() {
        probed.insert("PATH".into(), join_paths(&shell_path, container_path));
    }
    for entry in container_env {
        if let Some((key, value)) = entry.split_once('=')
            && key != "PATH"
            && project_keys.iter().any(|name| name == key)
        {
            probed.insert(key.into(), value.into());
        }
    }
    probed.into_iter().map(|(key, value)| format!("{key}={value}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_user_shell_or_bash_over_sh() {
        let passwd = "root:x:0:0:root:/root:/bin/sh\nnode:x:1000:1000::/home/node:/bin/zsh\n";
        assert_eq!(shell_of("node", passwd, "/bin/sh\n/bin/bash\n"), "/bin/zsh");
        assert_eq!(shell_of("1000:1000", passwd, "/bin/sh\n"), "/bin/zsh");
        assert_eq!(shell_of("", passwd, "/bin/sh\n/bin/bash\n"), "/bin/bash");
        assert_eq!(shell_of("root", passwd, "/bin/sh\n"), "/bin/sh");
    }

    #[test]
    fn arguments_follow_probe_mode() {
        assert_eq!(arguments_for("/bin/bash", "loginInteractiveShell"), ["-i", "-l", "-c"]);
        assert_eq!(arguments_for("/bin/bash", "loginShell"), ["-l", "-c"]);
        assert_eq!(arguments_for("/bin/bash", "interactiveShell"), ["-i", "-c"]);
        assert_eq!(arguments_for("/bin/tcsh", "loginInteractiveShell"), ["-ic"]);
        assert_eq!(arguments_for("/usr/bin/pwsh", "loginShell"), ["-Login", "-Command"]);
    }

    #[test]
    fn parses_environ_between_marks_and_joins_path() {
        let raw =
            b"banner\nMARKPATH=/root/.local/bin:/usr/bin\0COLOR=blue\0SHLVL=2\0EQ=a=b\0MARKtail";
        let probed = parse_environ(raw, b"MARK").unwrap();
        assert_eq!(probed.get("COLOR").map(String::as_str), Some("blue"));
        assert_eq!(probed.get("EQ").map(String::as_str), Some("a=b"));
        assert!(!probed.contains_key("SHLVL"));
        let container =
            vec!["PATH=/usr/local/go/bin:/usr/bin:/opt/cauldron/bin".into(), "COLOR=green".into()];
        let merged = merge_env(&container, probed, &["COLOR".into()]);
        assert!(merged.contains(&"COLOR=green".into()), "{merged:?}");
        assert!(
            merged.contains(
                &"PATH=/usr/local/go/bin:/root/.local/bin:/usr/bin:/opt/cauldron/bin".into()
            ),
            "{merged:?}"
        );
    }
}
