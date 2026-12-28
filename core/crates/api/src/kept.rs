//! Everything that takes room for this page, and what is lost without it: `/cauldron/v1/kept`. Docker
//! has nothing like it: `docker system df` only knows its own things, and not what they are for.

use serde::{Deserialize, Serialize};

/// All sizes are bytes on the disk.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kept {
    pub things: Vec<KeptThing>,
    /// The layers of images and builds, each one once, however many things have it.
    pub layers: Vec<KeptLayer>,
    /// How long all files of the page are, measured at the same moment. It is more than the sum: there is
    /// a reserve for a full disk, and files have places that are free.
    /// None if nobody knows it.
    pub total: Option<u64>,
    /// What all of it needs, as in [`MachineSpace`](crate::machine::MachineSpace), measured at the same moment.
    #[serde(default)]
    pub used: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptThing {
    pub kind: KeptKind,
    /// A volume has its name here. Things that are there once have none.
    pub id: String,
    /// What people call it. The step for something that a build has kept.
    pub names: Vec<String>,
    /// The name of the project that it belongs to.
    pub project: Option<String>,
    /// Without the layers. None if nobody knows it.
    pub size: Option<u64>,
    /// The digests of those that it needs. A layer goes with the last thing that has it.
    pub layers: Vec<String>,
    /// The IDs of the containers that need it, also of those that do not run. As long as there are any,
    /// it cannot be removed.
    pub needed_by: Vec<String>,
    /// Something uses it at this moment.
    pub is_busy: bool,
    /// In milliseconds since 1970. None if nobody has taken note of it.
    pub last_used: Option<f64>,
    /// Which container has used an image or a volume last. It can be gone.
    pub last_user: Option<LastUser>,
    pub returns: Returns,
    /// What tools keep to be faster the next time. It can be emptied at any time, also while a container
    /// uses it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_cache: bool,
    /// It belongs to Cauldron itself, and people have no reason to remove it.
    pub is_ours: bool,
}

/// As they were called then.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastUser {
    pub container: String,
    /// What the container was made from.
    pub image: String,
    pub project: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum KeptKind {
    /// What a container has changed in its files.
    Container,
    Image,
    Volume,
    /// A step of a build, or a folder of `RUN --mount=type=cache`.
    Build,
    /// Cauldron's own home folder, with the files of the person.
    Home,
    /// What earlier moments need.
    Moments,
    /// Programs that were translated for this browser.
    Programs,
    /// The list of all things, and the logs.
    Engine,
    /// What nobody can name.
    Other,
}

/// What a prune has left out although no container needs it, because it belongs to a project that is
/// still there. Docker's answers have no such field, and its clients pass over it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct Spared {
    pub kind: SparedKind,
    pub name: String,
    /// Its name.
    pub project: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SparedKind {
    /// The volume with everything that somebody has written in the project.
    Files,
    /// A volume of its containers.
    Data,
    Container,
    /// One that no pull and no build brings back.
    Image,
}

/// How something comes back after somebody has removed it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Returns {
    /// It is gone for ever. Also if nobody knows better.
    Never,
    /// By a download from its registry.
    Pull,
    /// By a build, as long as its files are there.
    Build,
    /// Cauldron makes it again when it needs it.
    ByItself,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptLayer {
    pub digest: String,
    pub size: u64,
}

impl Kept {
    /// How much room there is again without these things. A layer that something else has stays.
    pub fn freed_without(&self, is_gone: impl Fn(&KeptThing) -> bool) -> u64 {
        let own = self.things.iter().filter(|thing| is_gone(thing)).filter_map(|thing| thing.size);
        let has = |thing: &KeptThing, layer: &KeptLayer| thing.layers.contains(&layer.digest);
        let layers = self.layers.iter().filter(|layer| {
            let mut users = self.things.iter().filter(|thing| has(thing, layer)).peekable();
            users.peek().is_some() && users.all(&is_gone)
        });
        own.sum::<u64>() + layers.map(|layer| layer.size).sum::<u64>()
    }
}
