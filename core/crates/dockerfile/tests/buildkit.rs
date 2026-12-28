//! Runs the test files of BuildKit's own parser and lexer. They are not in this repository.
//! `core/README.md` says how to get them, and without them, these tests do nothing.

use std::fs;
use std::path::PathBuf;
use wci_dockerfile::go::{quote, quote_all};
use wci_dockerfile::parser::{Statement, parse};
use wci_dockerfile::shell::{Lexer, Variables};

fn files(path: &str) -> Option<PathBuf> {
    let cache = PathBuf::from(std::env::var_os("CAULDRON_MAIN")?).join(".cache/build/buildkit/src");
    let files = cache.join("frontend/dockerfile").join(path);
    files.exists().then_some(files)
}

/// As the function `Dump` of BuildKit writes a statement.
fn dump(statement: &Statement) -> String {
    let mut text = statement.keyword.to_lowercase();
    if !statement.flags.is_empty() {
        text += &format!(" {}", quote_all(&statement.flags));
    }
    if let Some(trigger) = &statement.trigger {
        return format!("{text} ({})", dump(trigger));
    }
    for argument in &statement.arguments {
        text += &format!(" {}", quote(argument));
    }
    text
}

#[test]
fn reads_dockerfiles_like_buildkit() {
    let Some(files) = files("parser/testfiles") else { return };
    let mut count = 0;
    for folder in fs::read_dir(files).unwrap() {
        let folder = folder.unwrap().path();
        let read = |name: &str| fs::read_to_string(folder.join(name)).unwrap();
        let parsed = parse(&read("Dockerfile")).unwrap();
        let dumped: String =
            parsed.statements.iter().map(|statement| format!("({})\n", dump(statement))).collect();
        assert_eq!(dumped, read("result"), "{}", folder.display());
        count += 1;
    }
    assert!(count > 30, "only {count} files");
}

#[test]
fn refuses_what_buildkit_refuses() {
    let Some(files) = files("parser/testfiles-negative") else { return };
    for folder in fs::read_dir(files).unwrap() {
        let file = folder.unwrap().path().join("Dockerfile");
        assert!(parse(&fs::read_to_string(&file).unwrap()).is_err(), "{}", file.display());
    }
}

#[test]
fn knows_the_lines() {
    let Some(file) = files("parser/testfile-line/Dockerfile") else { return };
    let parsed = parse(&fs::read_to_string(file).unwrap()).unwrap();
    let lines: Vec<_> = parsed.statements.iter().map(|s| (s.lines.first, s.lines.last)).collect();
    assert_eq!(lines, [(5, 5), (11, 12), (17, 31)]);
}

#[test]
fn fills_in_variables_like_buildkit() {
    let Some(file) = files("shell/envVarTest") else { return };
    let variables = ["PWD=/home", "SHELL=bash", "KOREAN=한국어", "NULL="].map(String::from);
    let variables = Variables::from_list(&variables);
    let mut count = 0;
    for line in fs::read_to_string(file).unwrap().lines() {
        // A means every system, U means Unix, and W means Windows.
        if !line.starts_with(['A', 'U']) {
            continue;
        }
        let [_, text, expected] = line.split('|').collect::<Vec<_>>()[..] else { panic!("{line}") };
        let expanded = Lexer::new('\\').expand(text.trim(), &variables);
        let expanded = expanded.map_or("error".into(), |expanded| expanded.text);
        assert_eq!(expanded, expected.trim(), "{line}");
        count += 1;
    }
    assert!(count > 200, "only {count} lines");
}

#[test]
fn splits_words_like_buildkit() {
    let Some(file) = files("shell/wordsTest") else { return };
    let mut list = Vec::new();
    for line in fs::read_to_string(file).unwrap().lines() {
        if let Some(variable) = line.strip_prefix("ENV") {
            list.push(variable.trim_start_matches(' ').to_owned());
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let (text, expected) = line.split_once('|').unwrap();
        let words = Lexer::new('\\').words(text.trim(), &Variables::from_list(&list));
        let words = words.unwrap_or_else(|_| vec!["error".into()]);
        let expected: Vec<&str> = expected.trim_start_matches(' ').split(',').collect();
        assert_eq!(words, expected, "{line}");
    }
}
