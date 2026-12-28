//! The steps that build an image. [`Planner`](crate::planner::Planner) finds them.

use crate::error::Lines;
use crate::image::Image;
use crate::instruction::Network;
use crate::lint::Warning;
use crate::mode::Mode;
use crate::mount::Sharing;
use crate::platform::Platform;
use std::collections::{BTreeMap, BTreeSet};
use wci_api::Labels;
use wci_api::image_name::ImageName;

/// What somebody can say about a build besides the Dockerfile.
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// `--build-arg`
    pub arguments: BTreeMap<String, String>,
    /// The name of a stage. Without it, the last one counts.
    pub target: Option<String>,
    /// `--label`
    pub labels: Labels,
    /// Where the build runs.
    pub build_platform: Platform,
    /// `--platform`
    pub platform: Option<Platform>,
    pub no_cache: NoCache,
    /// `--build-context`
    pub contexts: BTreeMap<String, NamedContext>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum NoCache {
    #[default]
    Never,
    Always,
    /// Only for some stages.
    Stages(Vec<String>),
}

/// What takes the place of a stage or an image with the same name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum NamedContext {
    Image(String),
    Files,
}

/// An image that the build needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BaseImage {
    /// As the Dockerfile calls it.
    pub text: String,
    pub name: ImageName,
    pub platform: Platform,
    /// Neither the Dockerfile nor somebody else has named the platform. If there is no image for this
    /// one, any other does that the machine can run, as with Docker.
    pub is_any: bool,
    /// Where the Dockerfile needs it.
    pub lines: Lines,
}

/// Everything that has to happen.
#[derive(Clone, Debug, Default)]
pub struct Plan {
    /// The images, with the title of the step that provides them.
    pub images: Vec<(BaseImage, String)>,
    /// Each only needs files from steps before it. Some may not be needed for the result.
    pub steps: Vec<Step>,
    /// The files of the image.
    pub result: State,
    /// The image without its layers. Every line in the history that is not `empty_layer` stands for
    /// one of them.
    pub image: Image,
    /// `HTTP_PROXY=...` and so on. Programs get them, but they do not change what a step is.
    pub proxies: Vec<String>,
    pub warnings: Vec<Warning>,
}

/// Files that are there at some moment of the build.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum State {
    #[default]
    Empty,
    /// Of an image in [`Plan::images`].
    Image(usize),
    /// After a step in [`Plan::steps`].
    Step(usize),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Source {
    /// The folder that somebody builds.
    Context,
    /// `--build-context`
    Named(String),
    State(State),
    /// Something from the web. There is nothing but this file.
    Web(Download),
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Download {
    pub url: String,
    /// What the file is called here.
    pub name: String,
    /// `--checksum`, or nothing.
    pub checksum: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Step {
    /// For example `[build 2/4] RUN make`.
    pub title: String,
    pub lines: Lines,
    /// The files that it changes.
    pub before: State,
    pub action: Action,
    pub ignores_cache: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    Run(RunAction),
    Copy(CopyAction),
    /// `WORKDIR`
    MakeFolder {
        path: String,
        owner: String,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RunAction {
    pub arguments: Vec<String>,
    pub environment: Vec<String>,
    pub user: String,
    pub folder: String,
    pub mounts: Vec<RunMount>,
    pub network: Network,
    /// A program from a here-document, which is only there for this step: its path and its text.
    pub script: Option<(String, String)>,
    pub platform: Platform,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunMount {
    /// Absolute. Empty for a secret that is only a variable.
    pub target: String,
    pub is_read_only: bool,
    pub content: Content,
}

/// What a program finds at a mount.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Content {
    Files {
        source: Source,
        path: String,
    },
    /// A folder that stays for the next build.
    Cache {
        id: String,
        sharing: Sharing,
        /// What is in it at the beginning.
        start: Option<(Source, String)>,
        owner: (u32, u32),
        mode: u32,
    },
    Memory {
        size: Option<i64>,
    },
    Secret {
        id: String,
        is_required: bool,
        variable: Option<String>,
        owner: (u32, u32),
        mode: u32,
    },
    Ssh {
        id: String,
        is_required: bool,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CopyAction {
    pub items: Vec<Item>,
    /// Absolute. It ends with `/` or `/.` if it has to be a folder.
    pub destination: String,
    /// `--chown`
    pub owner: String,
    pub mode: Option<Mode>,
    pub excludes: Vec<String>,
    /// The new layer does not depend on the files that are there.
    pub is_link: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Item {
    Files {
        source: Source,
        /// Absolute, from the root of the source. It can have wildcards.
        path: String,
        /// Archives become the files in them.
        unpacks: bool,
        /// With `--parents`: only what fits this pattern, but with the folders above it.
        inside: Option<String>,
    },
    /// A here-document.
    Text { name: String, text: String },
}

impl Plan {
    /// The steps and images that the result needs, directly or not.
    pub fn needed(&self) -> BTreeSet<State> {
        let mut needed = BTreeSet::new();
        let mut open = vec![self.result];
        while let Some(state) = open.pop() {
            if !needed.insert(state) {
                continue;
            }
            if let State::Step(index) = state {
                open.extend(self.steps[index].inputs());
            }
        }
        needed
    }
}

impl Step {
    /// All files that have to be there before it can start. The first ones are those that it changes.
    pub fn inputs(&self) -> Vec<State> {
        let mut action = self.action.clone();
        let sources = action.sources_mut().into_iter().filter_map(|source| match source {
            Source::State(state) => Some(*state),
            _ => None,
        });
        [self.before].into_iter().chain(sources).collect()
    }
}

impl Action {
    /// Whether the files do not depend on what was there before.
    pub fn is_link(&self) -> bool {
        matches!(self, Action::Copy(copy) if copy.is_link)
    }

    /// Everything that it takes files from.
    pub fn sources_mut(&mut self) -> Vec<&mut Source> {
        match self {
            Action::Run(run) => {
                let contents = run.mounts.iter_mut().map(|mount| &mut mount.content);
                let sources = contents.filter_map(|content| match content {
                    Content::Files { source, .. } => Some(source),
                    Content::Cache { start: Some((source, _)), .. } => Some(source),
                    _ => None,
                });
                sources.collect()
            }
            Action::Copy(copy) => {
                let sources = copy.items.iter_mut().filter_map(|item| match item {
                    Item::Files { source, .. } => Some(source),
                    _ => None,
                });
                sources.collect()
            }
            Action::MakeFolder { .. } => Vec::new(),
        }
    }
}
