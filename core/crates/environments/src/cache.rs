//! What the tools of a dev environment keep to be faster the next time, in `~/.cache`. It is in a volume
//! of the project, so that it is still there when somebody makes the container again.
//!
//! No two projects share one: whatever a stranger's project puts there, another one would run.

use crate::helper;
use crate::work::Work;
use serde_json::{Value, json};
use wci_api::environments::CACHE;
use wci_compose::docker::{Client, Result, is_missing};
use wci_core::home;

/// Compose has the name of the project and then `_` in its volumes, too. So it is no name of another
/// project.
fn volume(name: &str) -> String {
    format!("{name}_dev.cache")
}

pub fn mount(name: &str, folder: &str) -> Value {
    json!({
        "Type": "volume",
        "Source": volume(name),
        "Target": folder,
        "VolumeOptions": { "Labels": { CACHE: name } },
    })
}

pub async fn remove(docker: &Client, name: &str) -> Result<()> {
    match docker.remove_volume(&volume(name)).await {
        Err(error) if !is_missing(&error) => Err(error),
        _ => Ok(()),
    }
}

/// Where whoever works in a container with these settings has it. Not there if the project has
/// something at this place itself, or if they have no home folder.
pub async fn folder(work: &Work, image: &str, settings: &Value) -> Result<Option<String>> {
    let docker = &work.context.docker;
    let of_image = docker.image(image).await?.details.config;
    // The project counts, and then the image.
    let find = |name: &str, own: &Value, others: &Value| {
        let start = format!("{name}=");
        let value = |list: &Value| {
            let list = list.as_array().into_iter().flatten().filter_map(Value::as_str);
            list.filter_map(|it| it.strip_prefix(&start)).next_back().map(String::from)
        };
        value(own).or_else(|| value(others))
    };
    let image_config = Value::Object(of_image);
    let user = [&settings["User"], &image_config["User"]];
    let user = user.into_iter().filter_map(Value::as_str).find(|user| !user.is_empty());
    let from_variables = find("HOME", &settings["Env"], &image_config["Env"]);

    // It never starts, so it does not matter which programs the image has.
    let looks = json!({ "Image": image, "Cmd": helper::WAIT, "Labels": { helper::LABEL: "" } });
    let owner = ("container", docker.create_container("", "", &looks).await?.id);
    let look = async {
        let home = match from_variables {
            Some(home) => Some(home),
            None => match docker.file(&owner, "/etc/passwd").await {
                Ok(users) => home(user.unwrap_or("0"), &String::from_utf8_lossy(&users)),
                Err(error) if is_missing(&error) => None,
                Err(error) => return Err(error),
            },
        };
        // Without one, programs get the root of all files, and nobody works there.
        let home = home.map(|home| home.trim_end_matches('/').to_owned());
        let Some(home) = home.filter(|home| home.starts_with('/')) else { return Ok(None) };
        match docker.folder(&owner, &home).await {
            Ok(_) => Ok(Some(format!("{home}/.cache"))),
            Err(error) if is_missing(&error) => Ok(None),
            Err(error) => Err(error),
        }
    };
    let folder = look.await;
    docker.clear(&owner.1).await?;
    Ok(folder?.filter(|folder| !is_kept(&settings["HostConfig"], folder)))
}

/// Whether a container with these settings has a volume, a folder or memory there already. With all of
/// the home folder in a volume, nothing gets lost either.
fn is_kept(host: &Value, folder: &str) -> bool {
    let list = |name: &str| host[name].as_array().into_iter().flatten();
    let mounts = list("Mounts").filter_map(|mount| mount["Target"].as_str());
    // `SOURCE:TARGET:OPTIONS`
    let binds = list("Binds").filter_map(|bind| bind.as_str()?.split(':').nth(1));
    let memory = host["Tmpfs"].as_object().into_iter().flatten().map(|(target, _)| &**target);
    let mut all = mounts.chain(binds).chain(memory).map(|target| target.trim_end_matches('/'));
    all.any(|target| {
        folder.strip_prefix(target).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_place_of_the_project_stays_as_it_is() {
        let hosts = |target: &str| {
            [
                json!({ "Mounts": [{ "Type": "volume", "Source": "own", "Target": target }] }),
                json!({ "Binds": [format!("own:{target}:ro")] }),
                json!({ "Tmpfs": { target: "size=1g" } }),
            ]
        };
        for target in ["/home/dev/.cache", "/home/dev/.cache/", "/home/dev"] {
            assert!(hosts(target).iter().all(|host| is_kept(host, "/home/dev/.cache")), "{target}");
        }
        for target in
            ["/home/dev/.cache/pip", "/home/developer", "/home/dev/.cached", "/workspaces/shop"]
        {
            assert!(
                !hosts(target).iter().any(|host| is_kept(host, "/home/dev/.cache")),
                "{target}"
            );
        }
        assert!(!is_kept(&json!({}), "/root/.cache"));
    }
}
