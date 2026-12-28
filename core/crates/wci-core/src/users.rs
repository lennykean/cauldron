//! The users and groups of a container, as its own `/etc/passwd` and `/etc/group` name them.

use crate::api::{ApiError, Result};
use crate::container::Container;
use crate::host::{Bytes, Runtime, RuntimeError};
use crate::tar::{self, Reader};
use crate::{Engine, Host};

/// No list of users is longer than this.
const LONGEST: u64 = 16 << 20;

/// Who owns a file.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Owner {
    pub uid: u32,
    pub gid: u32,
}

/// Finds `user`, `user:group` or numbers. `passwd` and `group` are the contents of the files. A user
/// without a group gets the group from `passwd`, and a number that is not in there gets 0, as in
/// Docker.
pub(crate) fn find(text: &str, passwd: &str, group: &str) -> Result<Owner, String> {
    let (user, group_name) = match text.split_once(':') {
        Some((user, group)) => (user, Some(group)),
        None => (text, None),
    };
    // The name, a password, the user, the group.
    let fields = |line: &str| line.split(':').map(str::to_owned).collect::<Vec<_>>();
    let known = passwd.lines().map(fields).find(|line| {
        let uid = line.get(2).map_or("", String::as_str);
        line[0] == user || !uid.is_empty() && uid == user
    });
    let number = |line: &[String], at: usize| line.get(at).and_then(|text| text.parse().ok());
    let uid = known.as_ref().and_then(|line| number(line, 2)).or_else(|| user.parse().ok());
    let uid = uid
        .ok_or_else(|| format!("unable to find user {user}: no matching entries in passwd file"))?;
    let gid = match group_name.filter(|name| !name.is_empty()) {
        None => known.as_ref().and_then(|line| number(line, 3)).unwrap_or_default(),
        Some(name) => {
            let known = group.lines().map(fields).find(|line| line[0] == name);
            let gid = known.as_ref().and_then(|line| number(line, 2)).or_else(|| name.parse().ok());
            gid.ok_or_else(|| {
                format!("unable to find group {name}: no matching entries in group file")
            })?
        }
    };
    Ok(Owner { uid, gid })
}

/// The home folder of a user, or of one with this number. A group behind it does not matter.
pub fn home(text: &str, passwd: &str) -> Option<String> {
    let user = text.split(':').next()?;
    let mut lines = passwd.lines().map(|line| line.split(':').collect::<Vec<_>>());
    let line = lines.find(|line| line[0] == user || line.get(2) == Some(&user))?;
    line.get(5).filter(|home| home.starts_with('/')).map(|home| home.to_string())
}

impl<H: Host> Engine<H> {
    /// Finds a user in a container, no matter whether it runs.
    pub(crate) async fn find_owner(&self, container: &Container<H>, user: &str) -> Result<Owner> {
        let passwd = self.text_file(container, "/etc/passwd").await?;
        let group = self.text_file(container, "/etc/group").await?;
        find(user, &passwd, &group).map_err(ApiError::invalid)
    }

    /// Reads a file of a container. If there is none, that is the same as an empty one.
    pub(crate) async fn text_file(&self, container: &Container<H>, path: &str) -> Result<String> {
        let archive = match self.host.runtime().read_files(&container.place(), path, "file").await {
            Err(RuntimeError::NotFound(_)) => return Ok(String::new()),
            found => found?,
        };
        let mut reader = Reader::new(archive);
        let read = async {
            Ok(match reader.next().await? {
                Some(_) => String::from_utf8_lossy(&reader.all(LONGEST).await?).into_owned(),
                None => String::new(),
            })
        };
        read.await.map_err(|error: String| ApiError::internal(format!("{path}: {error}")))
    }

    /// Gives all files in an archive to the user that the container runs as.
    pub(crate) async fn for_user_of(
        &self,
        container: &Container<H>,
        archive: Bytes,
    ) -> Result<Bytes> {
        let user = container.definition().config.user.clone();
        if user.is_empty() {
            return Ok(archive);
        }
        let Owner { uid, gid } = self.find_owner(container, &user).await?;
        Ok(tar::rewrite(archive, move |entry| Some(tar::Entry { uid, gid, ..entry })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWD: &str = "root:x:0:0:root:/root:/bin/sh\nweb:x:33:34:web:/var/www:/bin/false\n";
    const GROUP: &str = "root:x:0:root\nweb:x:34:\nstaff:x:50:web\n";

    #[test]
    fn finds_users_by_name_and_by_number() {
        for (text, expected) in [
            ("root", Ok((0, 0))),
            ("web", Ok((33, 34))),
            ("33", Ok((33, 34))),
            ("web:staff", Ok((33, 50))),
            ("web:", Ok((33, 34))),
            ("1000", Ok((1000, 0))),
            ("1000:1001", Ok((1000, 1001))),
            ("0:staff", Ok((0, 50))),
            ("nobody", Err("unable to find user nobody: no matching entries in passwd file")),
            ("web:foo", Err("unable to find group foo: no matching entries in group file")),
        ] {
            let expected = expected.map(|(uid, gid)| Owner { uid, gid }).map_err(str::to_owned);
            assert_eq!(find(text, PASSWD, GROUP), expected, "{text}");
        }
        assert_eq!(find("5:6", "", ""), Ok(Owner { uid: 5, gid: 6 }));
    }

    #[test]
    fn finds_the_home_folder() {
        for (user, expected) in [
            ("web", Some("/var/www")),
            ("33:root", Some("/var/www")),
            ("0", Some("/root")),
            ("nobody", None),
        ] {
            assert_eq!(home(user, PASSWD).as_deref(), expected, "{user}");
        }
    }
}
