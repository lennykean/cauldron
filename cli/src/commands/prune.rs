//! What the commands that clean up have in common.

use crate::go::units::human_size;
use crate::json::{Get, Json};
use crate::output::{line, note};
use std::collections::BTreeMap;

/// What the engine has removed.
#[derive(Default)]
pub struct Pruned {
    /// One line for each thing, below a title.
    pub text: String,
    pub space: i64,
    /// What it has left out, because it belongs to a project.
    spared: Vec<Json>,
}

impl Pruned {
    pub fn new(report: &Json, title: &str, lines: impl IntoIterator<Item = String>) -> Pruned {
        let mut text = String::new();
        for line in lines {
            if text.is_empty() {
                text = format!("{title}:\n");
            }
            text += &line;
            text.push('\n');
        }
        let spared = report.list("Spared").to_vec();
        Pruned { text, space: report.int("SpaceReclaimed"), spared }
    }

    /// Prints it like Docker, and what has stayed as a message, so that no script reads that.
    pub fn show(self, has_space: bool) {
        if !self.text.is_empty() {
            line(self.text);
        }
        if has_space {
            line(format!("Total reclaimed space: {}", human_size(self.space as f64)));
        }
        if let Some(text) = words(&self.spared) {
            note(text);
        }
    }

    /// Several of them, one after the other.
    pub fn add(&mut self, other: Pruned) {
        if !other.text.is_empty() {
            line(other.text);
        }
        self.space += other.space;
        self.spared.extend(other.spared);
    }
}

/// `kept: blog (files), shop (2 containers, data)`, and how they go.
fn words(spared: &[Json]) -> Option<String> {
    let mut projects: BTreeMap<&str, BTreeMap<&str, usize>> = BTreeMap::new();
    for thing in spared {
        let kinds = projects.entry(thing.text("Project")).or_default();
        *kinds.entry(thing.text("Kind")).or_default() += 1;
    }
    let of_kind = |(kind, count): (&str, usize)| match (kind, count) {
        ("files" | "data", _) => kind.into(),
        (_, 1) => format!("1 {kind}"),
        _ => format!("{count} {kind}s"),
    };
    let names: Vec<&str> = projects.keys().copied().collect();
    let all: Vec<String> = projects
        .iter()
        .map(|(project, kinds)| {
            let kinds: Vec<_> = kinds.iter().map(|(kind, count)| of_kind((kind, *count))).collect();
            format!("{project} ({})", kinds.join(", "))
        })
        .collect();
    let (what, name) = match names[..] {
        [] => return None,
        [name] => ("an environment. To remove it with everything", name),
        _ => ("environments. To remove one with everything", "NAME"),
    };
    Some(format!("kept: {}, {what}: cauldron project-rm --volumes {name}", all.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::json;

    #[test]
    fn says_in_one_line_what_has_stayed() {
        let thing =
            |kind: &str, project: &str| json!({ "Kind": kind, "Name": "x", "Project": project });
        let shop = [thing("container", "shop"), thing("container", "shop"), thing("files", "shop")];
        assert_eq!(words(&[]), None);
        assert_eq!(
            words(&[thing("files", "blog")]).unwrap(),
            "kept: blog (files), an environment. To remove it with everything: cauldron project-rm --volumes blog"
        );
        assert_eq!(
            words(&[&shop[..], &[thing("data", "blog")]].concat()).unwrap(),
            "kept: blog (data), shop (2 containers, files), environments. To remove one with everything: cauldron project-rm --volumes NAME"
        );
    }
}
