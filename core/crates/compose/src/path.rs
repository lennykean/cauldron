use std::fmt;

/// Where in a project a value is: `services.web.ports[0]`.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Path(Vec<Step>);

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Step {
    Key(String),
    Item(usize),
}

impl Path {
    pub fn root() -> Path {
        Path::default()
    }

    /// A path of keys, for example `services.web`. Keys with a dot in them need [`Path::key`].
    pub fn of(keys: &str) -> Path {
        Path(keys.split('.').map(|key| Step::Key(key.into())).collect())
    }

    pub fn key(&self, key: &str) -> Path {
        self.with(Step::Key(key.into()))
    }

    pub fn item(&self, index: usize) -> Path {
        self.with(Step::Item(index))
    }

    fn with(&self, step: Step) -> Path {
        let mut steps = Vec::with_capacity(self.0.len() + 1);
        steps.extend_from_slice(&self.0);
        steps.push(step);
        Path(steps)
    }

    pub fn join(&self, more: &Path) -> Path {
        Path(self.0.iter().chain(&more.0).cloned().collect())
    }

    pub fn parent(&self) -> Path {
        Path(self.0[..self.0.len().saturating_sub(1)].to_vec())
    }

    pub fn steps(&self) -> &[Step] {
        &self.0
    }

    /// How long all its names are together, in bytes.
    pub fn length(&self) -> usize {
        let names = self.0.iter().filter_map(|step| match step {
            Step::Key(key) => Some(key.len()),
            Step::Item(_) => None,
        });
        names.sum()
    }

    /// The last key, or nothing for the root and for items of lists.
    pub fn last(&self) -> Option<&str> {
        match self.0.last()? {
            Step::Key(key) => Some(key),
            Step::Item(_) => None,
        }
    }

    pub fn starts_with(&self, other: &Path) -> bool {
        self.0.starts_with(&other.0)
    }

    /// Compares the path with a pattern such as `services.*.ports.[]`, where `*` stands for any
    /// key and `[]` for any item of a list.
    pub fn matches(&self, pattern: &str) -> bool {
        let mut parts = pattern.split('.');
        self.0.iter().all(|step| match (parts.next(), step) {
            (Some("*"), _) | (Some("[]"), Step::Item(_)) => true,
            (Some(part), Step::Key(key)) => part == key,
            _ => false,
        }) && parts.next().is_none()
    }
}

impl From<Vec<Step>> for Path {
    fn from(steps: Vec<Step>) -> Path {
        Path(steps)
    }
}

impl fmt::Display for Path {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (position, step) in self.0.iter().enumerate() {
            match step {
                Step::Key(key) if position == 0 => f.write_str(key)?,
                Step::Key(key) => write!(f, ".{key}")?,
                Step::Item(index) => write!(f, "[{index}]")?,
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_paths_with_patterns() {
        let path = Path::of("services.web.ports").item(2).key("target");
        assert_eq!(path.to_string(), "services.web.ports[2].target");
        assert!(path.matches("services.*.ports.[].target"));
        assert!(path.matches("services.web.ports.*.target"));
        assert!(!path.matches("services.*.ports.[]"));
        assert!(!path.matches("services.*.ports.[].target.x"));
        assert!(!Path::of("services.a").matches("services.[]"));
    }
}
