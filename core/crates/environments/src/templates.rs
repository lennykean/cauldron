//! What somebody can begin with who has nothing yet: an empty folder, and the tools of one language or
//! of several.

use crate::needs::Language;
use wci_api::environments::Template;

/// What stands between the languages in the ID of a template: `python-node`.
const AND: char = '-';

/// No language, only a system.
const PLAIN: &str = "linux";

/// Those that people see, the most usual ones first. Any other languages together work as well.
const OFFERED: [&str; 10] =
    ["python-node", "python", "node", "go", "rust", "java", "php", "ruby", "dotnet", PLAIN];

/// The languages of a template. Nothing if there is no such template.
pub fn languages(id: &str) -> Option<Vec<Language>> {
    if id == PLAIN {
        return Some(Vec::new());
    }
    id.split(AND).map(Language::by_id).collect()
}

pub fn all() -> Vec<Template> {
    let template = |id: &str| {
        let languages = languages(id)?;
        let names: Vec<&str> = languages.iter().map(|language| language.name).collect();
        let (title, text) = match &names[..] {
            [] => ("Linux".into(), "Debian with Git"),
            _ => (names.join(" and "), ""),
        };
        Some(Template {
            id: id.into(),
            title,
            text: text.into(),
            images: languages.iter().map(|language| language.image(None)).collect(),
        })
    };
    OFFERED.iter().filter_map(|id| template(id)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_templates_for_languages() {
        let all = all();
        assert_eq!(all.len(), OFFERED.len());
        assert_eq!((&*all[0].id, &*all[0].title), ("python-node", "Python and Node.js"));
        assert_eq!(all[0].images, ["python:3-slim", "node:lts-slim"]);
        assert_eq!(languages("node-go").unwrap().len(), 2);
        assert_eq!(languages("linux"), Some(Vec::new()));
        for id in ["", "cobol", "python-cobol", "Python"] {
            assert_eq!(languages(id), None, "{id}");
        }
    }
}
