//! What somebody can begin with who has nothing yet: an empty folder, and the tools of one language or
//! of several.

use crate::needs::{Choice, Language};
use wci_api::environments::Template;

/// What stands between the languages in the ID of a template: `python-node`.
const AND: char = '-';

const BUILT_IN: &str = "terminal";
const TERMINAL: &str = "cauldron/terminal:latest";

/// No language, only a system.
const PLAIN: &str = "linux";

/// Those that people see, the most usual ones first. Any other languages together work as well.
const OFFERED: [&str; 10] =
    ["python-node", "python", "node", "go", "rust", "java", "php", "ruby", "dotnet", PLAIN];

/// The languages of a template. Nothing if there is no such template.
fn languages(id: &str) -> Option<Vec<Language>> {
    if id == PLAIN {
        return Some(Vec::new());
    }
    id.split(AND).map(Language::by_id).collect()
}

pub fn choice(id: &str) -> Option<Choice> {
    match id {
        BUILT_IN => Some(Choice::Image(TERMINAL.into())),
        _ => languages(id).map(Choice::Languages),
    }
}

pub fn all() -> Vec<Template> {
    let template = |id: &str| {
        let languages = languages(id)?;
        let names: Vec<&str> = languages.iter().map(|language| language.name).collect();
        let (title, text) = match &names[..] {
            [] => ("Debian".into(), "Debian with Git"),
            _ => (names.join(" and "), ""),
        };
        Some(Template {
            id: id.into(),
            title,
            text: text.into(),
            images: languages.iter().map(|language| language.image(None)).collect(),
        })
    };
    let built_in = Template {
        id: BUILT_IN.into(),
        title: "Linux (built in)".into(),
        text: "Shell, Git and Vim. No download.".into(),
        images: vec![TERMINAL.into()],
    };
    std::iter::once(built_in).chain(OFFERED.iter().filter_map(|id| template(id))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_templates_for_languages() {
        let all = all();
        assert_eq!(all.len(), OFFERED.len() + 1);
        assert_eq!(all[0].images, [TERMINAL]);
        assert!(matches!(choice(&all[0].id), Some(Choice::Image(name)) if name == TERMINAL));
        assert_eq!(all.last().unwrap().title, "Debian");
        assert_eq!((&*all[1].id, &*all[1].title), ("python-node", "Python and Node.js"));
        assert_eq!(all[1].images, ["python:3-slim", "node:lts-slim"]);
        assert_eq!(languages("node-go").unwrap().len(), 2);
        assert_eq!(languages("linux"), Some(Vec::new()));
        for id in ["", "cobol", "python-cobol", "Python"] {
            assert_eq!(languages(id), None, "{id}");
        }
    }
}
