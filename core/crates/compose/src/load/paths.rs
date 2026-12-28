//! Makes the paths of a model absolute.

use super::canonical::{entries, items};
use crate::files::{clean, join};
use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Node, Value};

pub struct Folders<'a> {
    /// Where relative paths start.
    pub base: &'a str,
    /// What `~` stands for.
    pub home: Option<&'a str>,
    /// What the project is called.
    pub name: String,
    /// Whether these are only the files of a volume. Nothing is above its root folder then, except
    /// the project itself under its name, and nobody has a home folder.
    pub is_volume: bool,
}

impl Folders<'_> {
    /// `base` and `path` together, or `path` if it is absolute.
    pub fn absolute(&self, path: &str) -> String {
        let path = match (self.home, path.strip_prefix('~')) {
            (Some(home), Some(rest)) if rest.is_empty() || rest.starts_with('/') => {
                clean(&format!("{home}/{rest}"))
            }
            _ => path.into(),
        };
        if path.is_empty() || path.starts_with('/') || is_windows_path(&path) {
            return path;
        }
        join(self.base, &path)
    }

    /// Why a path leads to nothing, if it does.
    fn problem(&self, path: &str) -> Option<String> {
        if !self.is_volume || path.starts_with('/') {
            return None;
        }
        if self.is_of_person(path) {
            let leads_out = path.split('/').any(|part| part == "..");
            return leads_out.then(|| format!("{path} leads out of your files"));
        }
        if self.home.is_none() && path == "~" {
            return Some("a project can only have some of your files, and not all in ~".into());
        }
        let mut depth = 0;
        for part in self.base.split('/').chain(path.split('/')) {
            match part {
                "" | "." => {}
                ".." if depth == 0 => {
                    return Some(format!("{path} leads out of the volume with the project"));
                }
                ".." => depth -= 1,
                _ => depth += 1,
            }
        }
        None
    }

    /// Where a path leads to in the volume, if it leaves it and there is still only the project: the
    /// folder that it wants to mount, and where the project is in there. On a PC, `../..:/workspaces`
    /// is the usual way to have all projects of somebody at `/workspaces`.
    fn around(&self, path: &str) -> Option<(String, &str)> {
        if self.name.is_empty() {
            return None;
        }
        let mut parts = vec![&*self.name];
        for part in self.base.split('/').chain(path.split('/')) {
            match part {
                "" | "." => {}
                ".." => _ = parts.pop()?,
                part => parts.push(part),
            }
        }
        match parts.split_first() {
            None => Some(("/".into(), &self.name)),
            Some((name, rest)) if **name == self.name => Some((format!("/{}", rest.join("/")), "")),
            Some(_) => None,
        }
    }

    /// A volume has no home folder. This is a file that Cauldron keeps for the person.
    fn is_of_person(&self, path: &str) -> bool {
        self.is_volume && self.home.is_none() && path.starts_with("~/")
    }

    fn change(&self, node: Option<&mut Node>) {
        if let Some(node) = node
            && let Value::Text(path) = &node.value
        {
            node.value = self.absolute(path).into();
        }
    }

    /// The context of a build can be an address, too.
    fn change_context(&self, node: Option<&mut Node>) {
        let Some(node) = node else { return };
        if matches!(node.value, Value::Bool(_) | Value::Int(_) | Value::Big(_) | Value::Float(_)) {
            node.value = node.value.to_string().into();
        }
        if !node.text().is_some_and(is_address) {
            self.change(Some(node));
        }
    }

    pub fn resolve(&self, model: &mut Node) -> Vec<Problem> {
        let mut problems = Vec::new();
        for kind in ["services", "jobs"] {
            for (name, service) in entries(model.get_mut(kind)) {
                let path = Path::of(kind).key(name);
                self.resolve_service(service, &path, &mut problems);
            }
        }
        for kind in ["configs", "secrets"] {
            for (_, resource) in entries(model.get_mut(kind)) {
                self.change(resource.get_mut("file"));
            }
        }
        for (_, volume) in entries(model.get_mut("volumes")) {
            let is_local = volume.text_of("driver") == Some("local");
            let Some(options) = volume.get_mut("driver_opts").filter(|_| is_local) else {
                continue;
            };
            if options.text_of("o") == Some("bind") {
                self.change(options.get_mut("device"));
            }
        }
        problems
    }

    /// Changes one service, for example one that another file extends.
    pub fn resolve_service(&self, service: &mut Node, path: &Path, problems: &mut Vec<Problem>) {
        self.container(service, path, problems);
        for (index, hook) in items(service.get_mut("pre_start")).enumerate() {
            self.container(hook, &path.key("pre_start").item(index), problems);
        }
        if let Some(build) = service.get_mut("build") {
            self.change_context(build.get_mut("context"));
            for (_, context) in entries(build.get_mut("additional_contexts")) {
                self.change_context(Some(context));
            }
            for (_, key) in entries(build.get_mut("ssh")) {
                if !key.is_null() {
                    key.value = key.value.to_string().into();
                }
                self.change(Some(key));
            }
        }
        self.change(service.get_mut("extends").and_then(|extends| extends.get_mut("file")));
        for watch in items(service.get_mut("develop").and_then(|develop| develop.get_mut("watch")))
        {
            self.change(watch.get_mut("path"));
        }
    }

    fn container(&self, container: &mut Node, path: &Path, problems: &mut Vec<Problem>) {
        for file in items(container.get_mut("env_file")) {
            self.change(file.get_mut("path"));
        }
        for file in items(container.get_mut("label_file")) {
            self.change(Some(file));
        }
        for (index, volume) in items(container.get_mut("volumes")).enumerate() {
            if volume.text_of("type") != Some("bind") {
                continue;
            }
            let mut report = |message: &str| {
                let path = path.key("volumes").item(index);
                let message = format!("{path}: {message}");
                problems.push(Problem::error(message).at(volume.span).field(&path));
            };
            match volume.get("source").map(Node::text) {
                None | Some(Some("")) => {
                    report(
                        "invalid mount config for type \"bind\": field Source must not be empty",
                    );
                }
                Some(source) => {
                    let source = source.unwrap_or_default();
                    if let Some(problem) = self.problem(source) {
                        match self.around(source) {
                            Some((source, name)) => {
                                let target = volume.text_of("target").unwrap_or_default();
                                let target = clean(&format!("{target}/{name}"));
                                put(volume, "source", source);
                                put(volume, "target", target);
                                continue;
                            }
                            None => report(&problem),
                        }
                    }
                    if self.is_of_person(source) {
                        continue;
                    }
                }
            }
            self.change(volume.get_mut("source"));
        }
    }
}

fn put(node: &mut Node, field: &str, text: String) {
    if let Some(node) = node.get_mut(field) {
        node.value = text.into();
    }
}

/// `C:\folder` or `\\server\folder`.
fn is_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with("\\\\")
        || (bytes.len() > 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'/' | b'\\'))
}

fn is_address(context: &str) -> bool {
    const STARTS: [&str; 7] =
        ["https://", "http://", "git://", "ssh://", "github.com/", "git@", "service:"];
    context.contains("://") || STARTS.iter().any(|start| context.starts_with(start))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_paths_absolute() {
        let folders = Folders {
            base: "/work/app",
            home: Some("/home/me"),
            name: "app".into(),
            is_volume: false,
        };
        let cases = [
            ("./src", "/work/app/src"),
            ("../other/", "/work/other"),
            (".", "/work/app"),
            ("~", "/home/me"),
            ("~/data", "/home/me/data"),
            ("~you/data", "/work/app/~you/data"),
            ("/etc/../x/", "/etc/../x/"),
            ("../../../x", "/x"),
            ("", ""),
            ("C:\\x", "C:\\x"),
        ];
        for (path, expected) in cases {
            assert_eq!(folders.absolute(path), expected);
        }
    }

    #[test]
    fn stays_in_the_volume() {
        let folders = Folders { base: "/app", home: None, name: "shop".into(), is_volume: true };
        // Around the volume, there is only the project.
        for (path, expected) in [
            ("../..", Some(("/", "shop"))),
            ("../../shop/src", Some(("/src", ""))),
            ("../../x", None),
            ("../../..", None),
        ] {
            let expected = expected.map(|(source, name): (&str, _)| (source.to_string(), name));
            assert_eq!(folders.around(path), expected, "{path}");
        }
        for good in ["../other", "./a/../../b", ".", "/../x", "~you", "~/.aws"] {
            assert_eq!(folders.problem(good), None, "{good}");
        }
        for bad in ["../..", "../../x", "./../../app", "~", "~/../data"] {
            assert!(folders.problem(bad).is_some(), "{bad}");
        }
    }
}
