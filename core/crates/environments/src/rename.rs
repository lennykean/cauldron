//! Gives an environment another name. The name is everywhere: in the names of its containers and
//! volumes, in their labels, and in its folder. So the containers go, and `open` makes them again.

use crate::change::{self, more_containers};
use crate::list::folder_for;
use crate::words;
use crate::work::Work;
use wci_api::environments::{Environment, FOLDER, LABEL};
use wci_api::projects::Kind;
use wci_api::volumes::VolumeDetails;
use wci_compose::docker::{Result, failure};
use wci_compose::run::labels::{HASH, Labelled, PROJECT, Row};
use wci_core::NewName;

/// Nothing else has the new name.
pub async fn rename(work: &Work, environment: Environment, to: &str) -> Result<()> {
    let (context, name) = (&work.context, &work.name);
    if environment.service.is_some() {
        return Err(failure(words::belongs_to_compose(name)));
    }
    let Some(own) = &environment.volume else {
        return Err(failure(words::without_files(name)));
    };
    let volumes = context.docker.volumes(&[]).await?;
    let volumes = volumes.iter().filter(|volume| volume.name == *own || belongs(volume, name));
    let volumes: Vec<NewName> = volumes.map(|volume| renamed(volume, name, to)).collect();
    for container in more_containers(work).await? {
        // Nobody has written down how to make it again, so it cannot go.
        let details = context.docker.container(&container.id).await?;
        if details.mounts.iter().any(|it| volumes.iter().any(|volume| volume.from == it.name)) {
            return Err(failure(words::uses_files(&container.row().name)));
        }
    }

    change::remove(work, environment, false).await?;
    let row = Row::new(Kind::Volume, to);
    context.working(&row, "Copying");
    let record = work.known.records.get(name);
    work.owners.rename(name, to, volumes).await?;
    context.done(&row, "Created");
    work.known.records.remove(name);
    work.known.records.change(to, |new| {
        // Its containers are not there yet, and what has run in them has to run again.
        (new.skipped, new.start) = (record.skipped, record.start);
        (new.runs_only, new.configuration) = (record.runs_only, record.configuration);
        new.applied = record.applied;
        new.folder = record.folder;
        // Windows that show it find it again.
        new.was = Some(name.clone());
    });
    Ok(())
}

/// Whether it is one of the volumes of its Compose file.
fn belongs(volume: &VolumeDetails, name: &str) -> bool {
    volume.labels.as_ref().and_then(|labels| labels.get(PROJECT)).is_some_and(|it| it == name)
}

fn renamed(volume: &VolumeDetails, name: &str, to: &str) -> NewName {
    let from = volume.name.clone();
    let rest = from.strip_prefix(name).filter(|rest| rest.is_empty() || rest.starts_with('_'));
    let new = rest.map_or(from.clone(), |rest| format!("{to}{rest}"));
    let mut labels = volume.labels.clone().unwrap_or_default();
    for label in [LABEL, PROJECT] {
        if let Some(value) = labels.get_mut(label).filter(|value| *value == name) {
            *value = to.into();
        }
    }
    if let Some(folder) = labels.get_mut(FOLDER).filter(|folder| **folder == folder_for(name)) {
        *folder = folder_for(to);
    }
    // It has the old name in it. Compose would think that somebody has changed the volume.
    labels.remove(HASH);
    // The engine writes this one itself.
    labels.remove(wci_api::PROJECT);
    NewName { from, to: new, labels }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn volumes_get_the_new_name_and_labels() {
        let volume = |name: &str, labels: &[(&str, &str)]| VolumeDetails {
            name: name.into(),
            labels: Some(
                labels.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect(),
            ),
            ..VolumeDetails::default()
        };
        let own = volume("shop", &[(LABEL, "shop"), (FOLDER, "/workspaces/shop")]);
        let new = renamed(&own, "shop", "tea");
        assert_eq!(new.to, "tea");
        assert_eq!((&*new.labels[LABEL], &*new.labels[FOLDER]), ("tea", "/workspaces/tea"));

        let data = volume("shop_data", &[(PROJECT, "shop"), (HASH, "1234")]);
        assert!(belongs(&data, "shop") && !belongs(&data, "tea"));
        let new = renamed(&data, "shop", "tea");
        assert_eq!((&*new.to, &*new.labels[PROJECT], new.labels.len()), ("tea_data", "tea", 1));

        // Somebody has chosen this name in the Compose file.
        assert_eq!(renamed(&volume("shops", &[(PROJECT, "shop")]), "shop", "tea").to, "shops");
        // An image can have a folder of its own.
        let app = volume("shop", &[(FOLDER, "/app")]);
        assert_eq!(renamed(&app, "shop", "tea").labels[FOLDER], "/app");
    }
}
