//! `config`: shows what the files of a project mean.

use crate::json;
use crate::load::{Loaded, SECRET};
use crate::out::Out;
use crate::problem::Result;
use crate::project::fields::Format;
use crate::project::{Container, Project, Service};
use crate::template;
use crate::value::{Map, Node};
use crate::yaml;
use std::collections::BTreeMap;

/// What to show instead of the whole project, one name in each line.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Only {
    Services,
    Volumes,
    Networks,
    Models,
    Images,
    Profiles,
    /// The variables that the files are interpolated with.
    Environment,
    /// The variables that the files use. Needs a project without interpolation.
    Variables,
    /// The hashes of these services, or of all without names.
    Hashes(Vec<String>),
}

#[derive(Clone, Debug, Default)]
pub struct Options {
    /// YAML if there is nothing.
    pub format: Option<String>,
    pub only: Option<Only>,
    /// Shows only the images, for a file that pins them.
    pub lock_images: bool,
}

/// `loaded` has to be a good project, or at least to have a model if it is not interpolated.
pub fn show(loaded: &Loaded, options: &Options) -> Result<String> {
    if let Some(only) = &options.only {
        return show_only(loaded, only, options.format.as_deref().unwrap_or_default());
    }
    let format = match options.format.as_deref() {
        None | Some("" | "yaml") => Format::Yaml,
        Some("json") => Format::Json,
        Some(format) => return Err(format!("unsupported format {format:?}").into()),
    };
    let write = |out: &Out| match format {
        Format::Yaml => yaml::write(out),
        Format::Json => json::pretty(out),
    };
    let Some(project) = &loaded.project else {
        let mut root = model(loaded)?.clone();
        for (_, secret) in entries_mut(root.get_mut("secrets")) {
            secret.map_mut().and_then(|secret| secret.remove(SECRET));
        }
        if options.lock_images {
            keep_images(&mut root);
        }
        return Ok(write(&Out::from(&root.value)));
    };
    let out =
        if options.lock_images { images_of(project).write(format) } else { project.write(format) };
    // The dollar signs would be variables if somebody used this as a Compose file.
    Ok(write(&out).replace('$', "$$"))
}

fn model(loaded: &Loaded) -> Result<&Node> {
    Ok(&loaded.model.as_ref().ok_or("there is no project")?.root)
}

fn entries_mut(node: Option<&mut Node>) -> impl Iterator<Item = (&str, &mut Node)> {
    node.and_then(Node::map_mut).into_iter().flat_map(|map| map.iter_mut())
}

fn show_only(loaded: &Loaded, only: &Only, format: &str) -> Result<String> {
    if *only == Only::Variables {
        return variables(model(loaded)?, format);
    }
    let Some(project) = &loaded.project else {
        if *only == Only::Services {
            let services = model(loaded)?.get("services").and_then(Node::map);
            return Ok(lines(services.into_iter().flat_map(Map::keys)));
        }
        return Err("this needs a project with its variables replaced".into());
    };
    Ok(match only {
        Only::Services => lines(project.in_order()),
        Only::Volumes => lines(project.volumes.keys()),
        Only::Networks => lines(project.networks.keys()),
        Only::Models => {
            let models = project.models.values().map(|model| &model.model);
            lines(models.filter(|name| !name.is_empty()))
        }
        Only::Images => lines(images(project)),
        Only::Profiles => {
            let services = project.services.values().chain(project.disabled_services.values());
            let mut names: Vec<&String> = services.flat_map(|service| &service.profiles).collect();
            names.sort();
            names.dedup();
            lines(names)
        }
        Only::Environment => {
            lines(project.environment.iter().map(|(name, value)| format!("{name}={value}")))
        }
        Only::Hashes(names) => {
            for name in names {
                project.service(name)?;
            }
            let services = project.services.iter();
            let wanted =
                services.filter(|(name, _)| names.is_empty() || names.iter().any(|n| n == *name));
            lines(wanted.map(|(name, service)| format!("{name} {}", service.hash())))
        }
        Only::Variables => unreachable!("this has its own branch"),
    })
}

fn lines<T: std::fmt::Display>(items: impl IntoIterator<Item = T>) -> String {
    items.into_iter().map(|item| format!("{item}\n")).collect()
}

impl Project {
    /// The image of a service: the one it names, or the one that gets built for it.
    pub fn image_of(&self, name: &str, container: &Container) -> String {
        if container.image.is_empty() {
            format!("{}{name}", self.start_of_images())
        } else {
            container.image.clone()
        }
    }

    /// What the names of its images begin with. Docker does not take capital letters there.
    pub fn start_of_images(&self) -> String {
        format!("{}{}", self.name.to_lowercase(), self.separator())
    }
}

/// The images of all services, and those of their hooks.
fn images(project: &Project) -> Vec<String> {
    let mut images = Vec::new();
    for (name, service) in &project.services {
        let image = project.image_of(name, &service.container);
        let only_provider = service.provider.is_some()
            && service.container.image.is_empty()
            && service.workload.build.is_none();
        let hooks = service.pre_start.iter().map(|hook| hook.container.image.clone());
        let hooks: Vec<String> = hooks.filter(|hook| !hook.is_empty() && *hook != image).collect();
        if !only_provider {
            images.push(image);
        }
        images.extend(hooks);
    }
    let jobs = project.jobs.iter();
    images.extend(jobs.map(|(name, job)| project.image_of(name, &job.container)));
    images
}

/// A project that has nothing but its images.
fn images_of(project: &Project) -> Project {
    let mut images = Project::default();
    for (name, service) in &project.services {
        let mut only = Service::default();
        only.container.image = service.container.image.clone();
        only.container.volumes = service.container.volumes.clone();
        only.container.volumes.retain(|volume| volume.kind == "image");
        images.services.insert(name.clone(), only);
    }
    for (name, job) in &project.jobs {
        let mut only = crate::project::Job::default();
        only.container.image = job.container.image.clone();
        only.container.volumes = job.container.volumes.clone();
        only.container.volumes.retain(|volume| volume.kind == "image");
        images.jobs.insert(name.clone(), only);
    }
    images
}

/// The same for a model without types.
fn keep_images(root: &mut Node) {
    let Some(map) = root.map_mut() else { return };
    map.retain(|key, _| matches!(key, "services" | "jobs"));
    for services in map.values_mut() {
        for (_, service) in entries_mut(Some(services)) {
            let Some(service) = service.map_mut() else { continue };
            service.retain(|key, node| match key {
                "image" => true,
                "volumes" => node.list_mut().is_some_and(|volumes| {
                    volumes.retain(|volume| volume.text_of("type") == Some("image"));
                    !volumes.is_empty()
                }),
                _ => false,
            });
        }
    }
}

/// All variables that the texts of a model use.
pub fn used_variables(model: &Node) -> BTreeMap<String, template::Variable> {
    let mut found = BTreeMap::new();
    model.each_text(&mut |text| {
        for variable in template::variables(text) {
            found.insert(variable.name.clone(), variable);
        }
    });
    found
}

fn variables(model: &Node, format: &str) -> Result<String> {
    let variables = used_variables(model);
    let as_out = |names: [&str; 4]| {
        Out::map(variables.iter().map(|(name, variable)| {
            let values = [
                Out::from(&variable.name),
                Out::from(&variable.default),
                Out::from(&variable.alternative),
                Out::Bool(variable.required),
            ];
            (name, Out::Fields(names.map(String::from).into_iter().zip(values).collect()))
        }))
    };
    let indented = |text: String| {
        let line = |line: &str| {
            let spaces = line.len() - line.trim_start_matches(' ').len();
            format!("{}{line}\n", " ".repeat(spaces))
        };
        text.lines().map(line).collect::<String>()
    };
    Ok(match format {
        "yaml" => {
            indented(yaml::write(&as_out(["name", "defaultvalue", "presencevalue", "required"])))
        }
        "json" => {
            let text = json::pretty(&as_out(["Name", "DefaultValue", "PresenceValue", "Required"]));
            indented(text) + "\n"
        }
        "" | "table" | "pretty" => {
            let head = ["NAME", "REQUIRED", "DEFAULT VALUE", "ALTERNATE VALUE"].map(String::from);
            let rows = variables.into_values().map(|variable| {
                let required = variable.required.to_string();
                [variable.name, required, variable.default, variable.alternative]
            });
            table([head].into_iter().chain(rows).collect())
        }
        _ => return Err(format!("format value {format:?} could not be parsed").into()),
    })
}

/// Columns that are at least 20 characters wide.
fn table(rows: Vec<[String; 4]>) -> String {
    let widths: Vec<usize> = (0..3)
        .map(|column| {
            let longest = rows.iter().map(|row| row[column].chars().count()).max();
            20.max(longest.unwrap_or(0) + 3)
        })
        .collect();
    let mut text = String::new();
    for row in rows {
        for (cell, width) in row.iter().zip(&widths) {
            text += &format!("{cell:width$}");
        }
        text += &row[3];
        text.push('\n');
    }
    text
}
