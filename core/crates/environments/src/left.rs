//! Data that stayed when somebody removed a project. A new one with the same name does not get it by
//! itself, because a stranger's project can have this name. If it comes from the same place, or if
//! the person says so, it does.

use crate::git;
use crate::names;
use crate::owners::Owners;
use crate::words;
use crate::work::Work;
use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use wci_api::environments::{LEFT, LeftData, LeftVolume, Source};
use wci_api::volumes::VolumeDetails;
use wci_compose::docker::{Client, Result, failure};
use wci_compose::files::join;
use wci_compose::run::labels::{PROJECT, VOLUME};

/// Everything that is left, by the name of the project that it was for.
pub async fn all(
    docker: &Client,
    owners: &dyn Owners,
) -> Result<BTreeMap<String, Vec<VolumeDetails>>> {
    let containers = docker.containers(&[], true).await?;
    let used: BTreeSet<String> =
        containers.into_iter().flat_map(|it| it.mounts).map(|mount| mount.name).collect();
    let mut left: BTreeMap<String, Vec<VolumeDetails>> = BTreeMap::new();
    for volume in docker.volumes(&[]).await? {
        let project = label(&volume, PROJECT);
        if let Some(project) = project
            && label(&volume, VOLUME).is_some()
            && !used.contains(&volume.name)
            && owners.is_nobodys(&volume.name)
        {
            left.entry(project).or_default().push(volume);
        }
    }
    Ok(left)
}

fn label(volume: &VolumeDetails, name: &str) -> Option<String> {
    volume.labels.as_ref().and_then(|labels| labels.get(name)).cloned()
}

/// What an earlier project with this name has left. The name can have a number, because the engine
/// has already gone out of its way: `shop-2` finds what is left of `shop`.
pub fn of(
    all: &BTreeMap<String, Vec<VolumeDetails>>,
    name: &str,
    from: &Source,
    mut taken: BTreeSet<String>,
) -> Option<LeftData> {
    let (project, volumes) =
        all.get_key_value(name).or_else(|| all.get_key_value(names::without_number(name)))?;
    let source = volumes.iter().find_map(|volume| {
        label(volume, LEFT).and_then(|text| serde_json::from_str::<Source>(&text).ok())
    });
    let free = if project == name {
        taken.extend(all.keys().cloned());
        names::free(name, &taken)
    } else {
        name.into()
    };
    // If they come from different places, nobody can say that all of it is from the same one.
    let has_one = volumes.iter().all(|volume| label(volume, LEFT) == label(&volumes[0], LEFT));
    let is_same = has_one && source.as_ref().is_some_and(|source| is_same(source, from));
    let volumes = volumes.iter().map(|volume| LeftVolume {
        name: volume.name.clone(),
        volume: label(volume, VOLUME).unwrap_or_default(),
    });
    let volumes = volumes.collect();
    Some(LeftData {
        project: project.clone(),
        volumes,
        from: source.filter(|_| has_one),
        is_same,
        free,
    })
}

/// The data that stays says from now on where it is from.
pub fn leave(work: &Work, from: &Source) -> Result<()> {
    // How large the files were, and what was not in them, says nothing about that.
    let from = Source { size: None, left: Vec::new(), ..from.clone() };
    let from = serde_json::to_string(&from).expect("this is always valid JSON");
    work.owners.leave(&work.name, &from)
}

/// A database keeps its first password. If the project does not say those of its earlier data, and
/// Cauldron has made them up, they go into `.env`, as they did the first time. `unset` are the
/// variables without a value. Returns whether the file has changed.
pub async fn give_passwords(
    work: &Work,
    volume: &str,
    folder: &str,
    unset: impl IntoIterator<Item = &String>,
) -> Result<bool> {
    let kept = work.owners.passwords(&work.name);
    let mut wanted: Vec<_> =
        unset.into_iter().filter_map(|name| kept.get_key_value(name)).collect();
    if wanted.is_empty() {
        return Ok(false);
    }
    let (owner, path) = (("volume", volume.to_string()), join(folder, ".env"));
    let mut text = match work.files(volume).await?.read(&path).await {
        Ok(data) => String::from_utf8_lossy(&data).into_owned(),
        Err(error) if error.kind() == ErrorKind::NotFound => String::new(),
        Err(error) => return Err(failure(format!("Cannot read .env: {error}"))),
    };
    wanted.retain(|(name, _)| !text.lines().any(|line| is_about(line, name)));
    if wanted.is_empty() {
        return Ok(false);
    }
    if !text.is_empty() && !text.ends_with('\n') {
        text.push('\n');
    }
    for (name, value) in &wanted {
        text += &format!("{name}={}\n", quoted(value));
    }
    work.context.docker.write_file(&owner, &path, text).await?;
    let names: Vec<_> = wanted.into_iter().map(|(name, _)| name).collect();
    work.context.info(words::has_passwords(&work.name, &names));
    Ok(true)
}

fn is_about(line: &str, name: &str) -> bool {
    let line = line.trim_start();
    let line = line.strip_prefix("export ").unwrap_or(line).trim_start();
    line.strip_prefix(name).is_some_and(|rest| rest.trim_start().starts_with(['=', ':']))
}

/// Between these marks, nothing means anything to Compose.
fn quoted(value: &str) -> String {
    let is_plain = |letter: char| letter.is_ascii_alphanumeric() || "-_.".contains(letter);
    match value.chars().all(is_plain) {
        true => value.into(),
        false => format!("'{}'", value.replace('\'', r"\'")),
    }
}

/// Whether the files are from the same place, or are the same ones. The name of a folder says nothing.
fn is_same(one: &Source, other: &Source) -> bool {
    let address =
        |source: &Source| source.git.as_deref().map(|git| git::without_ending(git).to_owned());
    match (address(one), address(other)) {
        (Some(a), Some(b)) => a == b && one.branch == other.branch && one.path == other.path,
        (None, None) => one.mark.is_some() && one.mark == other.mark,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_what_comes_from_the_same_place() {
        let git = |address: &str| Source { git: Some(address.into()), ..Source::default() };
        let folder = |mark: Option<&str>| Source {
            folder: Some("shop".into()),
            mark: mark.map(String::from),
            ..Source::default()
        };
        let shop = git("https://github.com/acme/shop");
        assert!(is_same(&shop, &git("https://github.com/acme/shop.git")));
        assert!(is_same(&folder(Some("1f")), &folder(Some("1f"))));
        for (one, other) in [
            (shop.clone(), git("https://github.com/other/shop")),
            // Anybody can write into a branch of their own.
            (shop.clone(), Source { branch: Some("theirs".into()), ..shop.clone() }),
            (shop.clone(), Source { path: Some("web".into()), ..shop.clone() }),
            (shop.clone(), folder(Some("1f"))),
            (folder(Some("1f")), folder(Some("2f"))),
            // Two folders with this name.
            (folder(None), folder(None)),
        ] {
            assert!(!is_same(&one, &other), "{one:?} {other:?}");
        }
    }
}
