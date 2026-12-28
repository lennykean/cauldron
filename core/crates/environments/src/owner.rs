//! Gives new, empty volumes mounted inside a project folder (such as `node_modules`, `.venv`, or
//! `vendor`) to the user of the dev container once. Non-empty volumes keep their existing owner.

use crate::programs;
use wci_api::containers::MountPoint;
use wci_api::exec::ExecOptions;
use wci_compose::docker::{Client, Result, failure};

/// Prints `uid:gid` of the container's default user.
const WHO: &str = r#"echo "$(id -u):$(id -g)""#;

/// Gives each empty mounted directory to `$1`, leaving non-empty directories untouched.
const GIVE_EMPTY: &str = r#"owner=$1; shift
status=0
for d in "$@"; do
    [ -d "$d" ] || continue
    entries=$(ls -A "$d") || { status=1; continue; }
    if [ -z "$entries" ]; then
        chown "$owner" "$d" || status=1
    fi
done
exit "$status""#;

/// Gives every writable empty volume mounted strictly inside `folder` to the user of `container`.
pub async fn give_empty_volumes(
    docker: &Client,
    container: &str,
    folder: &str,
    project_volume: &str,
) -> Result<()> {
    let details = docker.container(container).await?;
    if is_root(&details.config.user) {
        return Ok(());
    }
    let targets = inside_volumes(&details.mounts, folder, project_volume);
    if targets.is_empty() {
        return Ok(());
    }
    let run = async |user: &str, cmd: Vec<String>| {
        let options = ExecOptions {
            cmd: Some(cmd),
            user: user.into(),
            working_dir: folder.into(),
            ..ExecOptions::default()
        };
        let mut output = String::new();
        let code = programs::run(docker, container, options, |line| output = line.text.into());
        match code.await? {
            0 => Ok(output),
            code if output.is_empty() => Err(failure(format!("it ended with code {code}"))),
            _ => Err(failure(output)),
        }
    };
    let owner = run("", ["sh", "-c", WHO].map(String::from).to_vec()).await?;
    let owner = owner.trim();
    if owner.is_empty() || owner.starts_with("0:") {
        return Ok(());
    }
    let mut cmd = ["sh", "-c", GIVE_EMPTY, "sh", owner].map(String::from).to_vec();
    cmd.extend(targets);
    run("0:0", cmd).await.map(drop)
}

/// Writable volume mount targets strictly inside `folder` (excluding `project_volume` itself).
fn inside_volumes(mounts: &[MountPoint], folder: &str, project_volume: &str) -> Vec<String> {
    let root = folder.trim_end_matches('/');
    mounts
        .iter()
        .filter(|mount| mount.kind == "volume" && mount.rw && mount.name != project_volume)
        .filter_map(|mount| {
            let dest = mount.destination.trim_end_matches('/');
            let rest = dest.strip_prefix(root)?;
            (rest.starts_with('/') && rest.len() > 1).then(|| dest.to_string())
        })
        .collect()
}

fn is_root(user: &str) -> bool {
    matches!(user.split(':').next(), None | Some("" | "0" | "root"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mount(kind: &str, name: &str, destination: &str, rw: bool) -> MountPoint {
        MountPoint {
            kind: kind.into(),
            name: name.into(),
            destination: destination.into(),
            rw,
            ..MountPoint::default()
        }
    }

    #[test]
    fn knows_root() {
        for user in ["", "0", "root", "0:0", "root:docker"] {
            assert!(is_root(user), "{user}");
        }
        for user in ["node", "1000", "1000:0", "rooty"] {
            assert!(!is_root(user), "{user}");
        }
    }

    #[test]
    fn picks_only_writable_subvolumes_inside_project() {
        let mounts = vec![
            mount("volume", "shop", "/workspaces/shop", true),
            mount("volume", "shop", "/workspaces/shop/sub", true),
            mount("volume", "shop_node_modules", "/workspaces/shop/node_modules", true),
            mount("volume", "", "/workspaces/shop/web/.venv/", true),
            mount("volume", "ro_vendor", "/workspaces/shop/vendor", false),
            mount("bind", "", "/workspaces/shop/socket", true),
            mount("volume", "other", "/workspaces/shop-extra/node_modules", true),
            mount("volume", "shop_dev.cache", "/home/node/.cache", true),
        ];
        assert_eq!(
            inside_volumes(&mounts, "/workspaces/shop", "shop"),
            vec!["/workspaces/shop/node_modules", "/workspaces/shop/web/.venv"]
        );
    }

    #[test]
    fn give_empty_script_handles_filled_volumes_and_reports_real_errors() {
        use std::fs;
        use std::process::Command;

        let base = std::env::temp_dir().join(format!("cauldron-give-empty-{}", std::process::id()));
        let empty = base.join("empty");
        let full = base.join("full");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&empty).unwrap();
        fs::create_dir_all(&full).unwrap();
        fs::write(full.join("file"), b"data").unwrap();

        let who = Command::new("sh").args(["-c", WHO]).output().unwrap();
        assert!(who.status.success());
        let owner = String::from_utf8(who.stdout).unwrap();
        let owner = owner.trim();

        let run = |dirs: &[&std::path::Path]| {
            let mut cmd = Command::new("sh");
            cmd.args(["-c", GIVE_EMPTY, "sh", owner]);
            for dir in dirs {
                cmd.arg(dir);
            }
            cmd.status().unwrap().code()
        };

        assert_eq!(run(&[&empty]), Some(0), "empty volume exits 0");
        assert_eq!(run(&[&full]), Some(0), "filled volume exits 0 without false warning");
        assert_eq!(run(&[&empty, &full]), Some(0), "empty then filled exits 0");
        assert_eq!(run(&[&full, &empty]), Some(0), "filled then empty exits 0");
        // Invalid owner makes chown fail on an earlier volume even when a later filled volume succeeds.
        let bad = Command::new("sh")
            .args(["-c", GIVE_EMPTY, "sh", "no-such-user-99999:no-such-group-99999"])
            .arg(&empty)
            .arg(&full)
            .status()
            .unwrap();
        assert_ne!(bad.code(), Some(0), "real chown failure on earlier volume is reported");

        let _ = fs::remove_dir_all(&base);
    }
}
