//! Reads single values of TOML files. For the version that a project wants to have, this is enough.

/// The value of a key in a table, as text. A list comes as it is written, up to the end of the line.
pub fn value(text: &str, table: &str, key: &str) -> Option<String> {
    let mut is_there = table.is_empty();
    for line in text.lines().map(str::trim) {
        if let Some(name) = line.strip_prefix('[') {
            is_there = name.split(']').next().map(str::trim) == Some(table);
            continue;
        }
        let Some((name, value)) = line.split_once('=').filter(|_| is_there) else { continue };
        if name.trim().trim_matches(['"', '\'']) != key {
            continue;
        }
        let value = value.trim();
        let quote = value.chars().next().filter(|first| matches!(first, '"' | '\''));
        return Some(match quote {
            Some(quote) => value[1..].split(quote).next().unwrap_or_default().into(),
            None => value.split('#').next().unwrap_or_default().trim().into(),
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_single_values() {
        let text = "name = 'x'\n[project]\nname = \"shop\"  # Our shop\nrequires-python = \
                    \">=3.11,<3.14\"\ndependencies = [\n  \"flask\",\n]\n\n[ tool.poetry.dependencies \
                    ]\n\"python\" = '^3.12'\nlines = 120 # wide\n";
        for (table, key, expected) in [
            ("", "name", Some("x")),
            ("project", "name", Some("shop")),
            ("project", "requires-python", Some(">=3.11,<3.14")),
            ("project", "dependencies", Some("[")),
            ("tool.poetry.dependencies", "python", Some("^3.12")),
            ("tool.poetry.dependencies", "lines", Some("120")),
            ("project", "python", None),
            ("tool", "name", None),
        ] {
            assert_eq!(value(text, table, key).as_deref(), expected, "{table} {key}");
        }
    }
}
