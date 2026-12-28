//! What programs may do besides the rights of their user: `--cap-add`, `--cap-drop` and
//! `--security-opt`.

use crate::api::{ApiError, Result};
use wci_api::containers::HostConfig;

/// Linux's capabilities. The place in the list is the number of each.
const CAPABILITIES: [&str; 41] = [
    "CHOWN",
    "DAC_OVERRIDE",
    "DAC_READ_SEARCH",
    "FOWNER",
    "FSETID",
    "KILL",
    "SETGID",
    "SETUID",
    "SETPCAP",
    "LINUX_IMMUTABLE",
    "NET_BIND_SERVICE",
    "NET_BROADCAST",
    "NET_ADMIN",
    "NET_RAW",
    "IPC_LOCK",
    "IPC_OWNER",
    "SYS_MODULE",
    "SYS_RAWIO",
    "SYS_CHROOT",
    "SYS_PTRACE",
    "SYS_PACCT",
    "SYS_ADMIN",
    "SYS_BOOT",
    "SYS_NICE",
    "SYS_RESOURCE",
    "SYS_TIME",
    "SYS_TTY_CONFIG",
    "MKNOD",
    "LEASE",
    "AUDIT_WRITE",
    "AUDIT_CONTROL",
    "SETFCAP",
    "MAC_OVERRIDE",
    "MAC_ADMIN",
    "SYSLOG",
    "WAKE_ALARM",
    "BLOCK_SUSPEND",
    "AUDIT_READ",
    "PERFMON",
    "BPF",
    "CHECKPOINT_RESTORE",
];

const ALL: u64 = (1 << CAPABILITIES.len()) - 1;

/// What Docker gives every container: CHOWN, DAC_OVERRIDE, FOWNER, FSETID, KILL, SETGID, SETUID,
/// SETPCAP, NET_BIND_SERVICE, NET_RAW, SYS_CHROOT, MKNOD, AUDIT_WRITE and SETFCAP.
pub(crate) const USUAL: u64 = 0xa804_25fb;

/// Refuses what does not exist, and warns about what has no effect.
pub(crate) fn check(host: &HostConfig, warnings: &mut Vec<String>) -> Result<()> {
    capabilities(host)?;
    for entry in host.security_opt.iter().flatten() {
        match split(entry) {
            (NO_NEW_PRIVILEGES, value) if parse_switch(value).is_some() => {}
            // There is nothing to turn off.
            ("seccomp" | "apparmor", "unconfined") | ("label", "disable") | ("disable", "") => {}
            (name @ ("seccomp" | "apparmor" | "label"), _) => warnings.push(format!(
                "HostConfig.SecurityOpt has no effect for {name}: wci has no seccomp, AppArmor or SELinux. Containers are kept apart by the browser"
            )),
            _ => {
                let place = if entry.contains(['=', ':']) { 2 } else { 1 };
                let problem = format!("invalid --security-opt {place}: \"{entry}\"");
                return Err(ApiError::invalid(problem));
            }
        }
    }
    Ok(())
}

/// Which capabilities the programs have, with one bit for each.
pub(crate) fn capabilities(host: &HostConfig) -> Result<u64> {
    let added = read("CapAdd", &host.cap_add)?;
    let dropped = read("CapDrop", &host.cap_drop)?;
    let all_but_some = added == ALL && dropped != ALL;
    Ok(if all_but_some { ALL & !dropped } else { USUAL & !dropped | added })
}

fn read(option: &str, names: &Option<Vec<String>>) -> Result<u64> {
    let mut set = 0;
    for name in names.iter().flatten() {
        let name = name.to_ascii_uppercase();
        if name == "ALL" {
            set = ALL;
            continue;
        }
        let name = name.strip_prefix("CAP_").unwrap_or(&name);
        let number = CAPABILITIES.iter().position(|known| *known == name).ok_or_else(|| {
            ApiError::invalid(format!("invalid {option}: unknown capability: \"CAP_{name}\""))
        })?;
        set |= 1 << number;
    }
    Ok(set)
}

const NO_NEW_PRIVILEGES: &str = "no-new-privileges";

/// Whether a program with the set-user-ID bit runs with the rights of the user who starts it.
pub(crate) fn no_new_privileges(host: &HostConfig) -> bool {
    let mut entries = host.security_opt.iter().flatten().map(|entry| split(entry));
    let last = entries.rfind(|(name, _)| *name == NO_NEW_PRIVILEGES);
    last.and_then(|(_, value)| parse_switch(value)).unwrap_or(false)
}

/// The name and the value of an entry in `--security-opt`, for example `seccomp=unconfined`.
fn split(entry: &str) -> (&str, &str) {
    entry.split_once('=').or_else(|| entry.split_once(':')).unwrap_or((entry, ""))
}

/// `docker` sends what the user has written, and this is everything that Docker understands.
fn parse_switch(text: &str) -> Option<bool> {
    match text {
        "" | "1" | "t" | "T" | "true" | "TRUE" | "True" => Some(true),
        "0" | "f" | "F" | "false" | "FALSE" | "False" => Some(false),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As in `/proc/self/status`.
    fn with(add: &[&str], drop: &[&str]) -> String {
        let list = |names: &[&str]| Some(names.iter().map(|&name| name.into()).collect());
        let host = HostConfig { cap_add: list(add), cap_drop: list(drop), ..<_>::default() };
        capabilities(&host).map_or_else(|error| error.message, |set| format!("{set:016x}"))
    }

    /// What the real Docker does.
    #[test]
    fn combines_what_is_added_and_dropped() {
        assert_eq!(with(&[], &[]), "00000000a80425fb");
        assert_eq!(with(&["NET_ADMIN", "cap_ipc_lock"], &["chown"]), "00000000a80475fa");
        assert_eq!(with(&["setuid"], &["ALL"]), "0000000000000080");
        assert_eq!(with(&["ALL"], &["MKNOD"]), "000001fff7ffffff");
        assert_eq!(with(&["ALL"], &["ALL"]), "000001ffffffffff");
        let expected = "invalid CapDrop: unknown capability: \"CAP_NOTHING\"";
        assert_eq!(with(&[], &["nothing"]), expected);
    }

    #[test]
    fn says_what_has_no_effect() {
        let checked = |entries: &[&str]| {
            let entries = entries.iter().map(|&entry| entry.into()).collect();
            let host = HostConfig { security_opt: Some(entries), ..<_>::default() };
            let mut warnings = Vec::new();
            check(&host, &mut warnings).map(|()| (no_new_privileges(&host), warnings.len()))
        };
        assert_eq!(checked(&["no-new-privileges"]).unwrap(), (true, 0));
        assert_eq!(checked(&["no-new-privileges:false"]).unwrap(), (false, 0));
        assert_eq!(checked(&["seccomp=unconfined", "label=disable"]).unwrap(), (false, 0));
        assert_eq!(checked(&["seccomp={}", "no-new-privileges=true"]).unwrap(), (true, 1));
        for (wrong, place) in [("nonsense", 1), ("no-new-privileges=maybe", 2)] {
            let error = checked(&[wrong]).unwrap_err();
            assert_eq!(error.message, format!("invalid --security-opt {place}: \"{wrong}\""));
        }
    }
}
