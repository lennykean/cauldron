//! A project with types: what its services are, and which of them are used.

pub mod fields;
mod hash;
mod instead;
mod rules;
mod select;
mod types;
pub mod words;

pub use fields::{
    Always, Bytes, Command, DeviceCount, Duration, Environment, FileMode, Hosts, Limit,
    ManyOptions, OnByDefault,
};
pub use rules::check;
pub use select::{Follow, has_profile, matches};
pub use types::*;

use crate::env_file::Variables;
use crate::load::Model as Written;
use crate::out::Out;
use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Map, Node};
use fields::{Field, Format, Reader};
use std::collections::{BTreeMap, BTreeSet};

/// Something of the project by its name there.
pub type ByName<T> = BTreeMap<String, T>;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Project {
    pub name: String,
    /// Where relative paths start.
    pub folder: String,
    pub files: Vec<String>,
    /// The files with variables that somebody has named, so not `.env`.
    pub env_files: Vec<String>,
    pub environment: Variables,
    pub profiles: Vec<String>,
    /// Whether names have `_` in between, and not `-`.
    pub is_compatible: bool,
    /// The contents of the seccomp profiles that `security_opt` names, by their path there.
    pub seccomp: BTreeMap<String, String>,
    pub services: ByName<Service>,
    /// Services that no active profile has, or that nobody has asked for.
    pub disabled_services: ByName<Service>,
    /// Services that are made, but only start when somebody wants them. A `.cauldron` file says so.
    pub on_demand: BTreeSet<String>,
    pub jobs: ByName<Job>,
    pub disabled_jobs: ByName<Job>,
    pub networks: ByName<Network>,
    pub volumes: ByName<Volume>,
    pub secrets: ByName<FileObject>,
    pub configs: ByName<FileObject>,
    pub models: ByName<Model>,
    /// The fields that begin with `x-`.
    pub extensions: Map,
}

impl Project {
    /// Gives a model its types. Returns what is wrong, too.
    pub fn read(model: &Written) -> (Project, Vec<Problem>) {
        let mut reader = Reader::default();
        let mut project = Project {
            name: model.name.clone(),
            folder: model.folder.clone(),
            files: model.files.clone(),
            env_files: model.env_files.clone(),
            environment: model.environment.clone(),
            is_compatible: model.is_compatible,
            ..Project::default()
        };
        fn read<T: Field>(model: &Written, kind: &str, reader: &mut Reader) -> ByName<T> {
            let node = model.root.get(kind);
            node.map(|node| reader.key(kind, |reader| fields::read_named(node, reader)))
                .unwrap_or_default()
        }
        project.services = read(model, "services", &mut reader);
        project.jobs = read(model, "jobs", &mut reader);
        project.networks = read(model, "networks", &mut reader);
        project.volumes = read(model, "volumes", &mut reader);
        project.secrets = read(model, "secrets", &mut reader);
        project.configs = read(model, "configs", &mut reader);
        project.models = read(model, "models", &mut reader);
        for (key, node) in model.root.map().into_iter().flat_map(Map::iter) {
            if key.starts_with("x-") {
                project.extensions.insert(key, node.clone());
            }
        }
        project.use_profiles(model.profiles.clone());
        (project, reader.problems)
    }

    /// What is between the parts of a name.
    pub fn separator(&self) -> &'static str {
        if self.is_compatible { "_" } else { "-" }
    }

    /// The project as `docker compose config` shows it.
    pub fn write(&self, format: Format) -> Out {
        fn write<T: Field>(things: &ByName<T>, format: Format) -> Out {
            Out::map(things.iter().map(|(name, thing)| (name, thing.write(format))))
        }
        let mut fields = vec![
            ("name".to_string(), Out::from(&self.name)),
            ("services".into(), write(&self.services, format)),
        ];
        // Docker Compose writes the name of a job twice, but only in YAML.
        let jobs = Out::map(self.jobs.iter().map(|(name, job)| match job.write(format) {
            Out::Fields(mut fields) if format == Format::Yaml => {
                fields.insert(0, ("name".into(), name.into()));
                (name, Out::Fields(fields))
            }
            job => (name, job),
        }));
        let others = [
            ("jobs", jobs),
            ("networks", write(&self.networks, format)),
            ("volumes", write(&self.volumes, format)),
            ("secrets", write(&self.secrets, format)),
            ("configs", write(&self.configs, format)),
            ("models", write(&self.models, format)),
        ];
        for (key, value) in others {
            // Docker Compose has forgotten the models in JSON.
            if value != Out::Map(Vec::new()) && !(key == "models" && format == Format::Json) {
                fields.push((key.into(), value));
            }
        }
        fields.extend(fields::sorted_extensions(&self.extensions));
        match format {
            Format::Yaml => Out::Fields(fields),
            Format::Json => Out::Map(fields),
        }
    }
}

/// Adds places to problems that only know the field.
pub fn locate(problems: &mut [Problem], model: &Node) {
    for problem in problems {
        if problem.span.is_none()
            && let Some(path) = &problem.field
        {
            let mut place = None;
            let mut node = model;
            for step in path.steps() {
                let next = match step {
                    crate::path::Step::Key(key) => node
                        .map()
                        .and_then(|map| map.get(key).map(|node| (map.key_span(key), node))),
                    crate::path::Step::Item(index) => {
                        node.list().and_then(|list| list.get(*index)).map(|node| (node.span, node))
                    }
                };
                let Some((span, inner)) = next else { break };
                if span.is_known() {
                    place = Some(span);
                }
                node = inner;
            }
            problem.span = place;
        }
    }
}

/// Where a service is in the project.
fn service_path(name: &str) -> Path {
    Path::of("services").key(name)
}
