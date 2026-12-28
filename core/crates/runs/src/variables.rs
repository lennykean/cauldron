//! Finds out from the output of a program which variables it wants to have.

/// Near a name that is a variable, there is one of these words, or a value. Without any, the name can
/// be the code of an error, such as `MODULE_NOT_FOUND`.
const HINTS: [&str; 14] = [
    "configure",
    "define",
    "defined",
    "env",
    "environment",
    "missing",
    "must",
    "need",
    "provide",
    "required",
    "set",
    "specify",
    "undefined",
    "variable",
];

/// How names of errors begin or end that look like variables.
const ERRORS: [&str; 5] = ["ERR_", "_ERR", "_ERROR", "_NOT_FOUND", "_FAILED"];

/// The variables that the last lines name and that are not set, in the order of the text. Also returns
/// the lines that name the first one.
pub fn named(lines: &[String], is_set: impl Fn(&str) -> bool) -> (Vec<String>, Vec<String>) {
    let mut names: Vec<String> = Vec::new();
    let mut about = Vec::new();
    // Programs write a list below the sentence that explains it.
    for passage in lines.split(|line| line.trim().is_empty()) {
        if !passage.iter().any(|line| has_hint(line)) {
            continue;
        }
        for line in passage {
            for name in words(line).filter(|name| is_variable(name) && !is_set(name)) {
                if !names.iter().any(|known| known == name) {
                    names.push(name.into());
                }
                if names[0] == name && about.last() != Some(line) {
                    about.push(line.clone());
                }
            }
        }
    }
    // `X_FILE` names a file that has the value of `X`. Nobody has one here.
    let all = names.clone();
    names.retain(|name| !name.strip_suffix("_FILE").is_some_and(|it| all.iter().any(|x| x == it)));
    (names, about)
}

fn words(line: &str) -> impl Iterator<Item = &str> {
    line.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
}

fn has_hint(line: &str) -> bool {
    words(line).any(|word| {
        let word = word.to_ascii_lowercase();
        HINTS.contains(&word.strip_suffix('s').unwrap_or(&word)) || HINTS.contains(&&*word)
    }) || is_assigned(line)
}

/// Whether the line shows how to set one: `-e NAME=value`.
fn is_assigned(line: &str) -> bool {
    line.match_indices('=').any(|(at, _)| words(&line[..at]).last().is_some_and(is_variable))
}

/// Two words at least: a single one in capitals is often only loud, such as `ERROR`.
fn is_variable(word: &str) -> bool {
    let is_name = |c: char| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_';
    let parts = word.split('_').filter(|part| !part.is_empty()).count();
    word.starts_with(|c: char| c.is_ascii_uppercase())
        && parts > 1
        && word.chars().all(is_name)
        && !ERRORS.iter().any(|it| word.starts_with(it) || word.ends_with(it))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str) -> Vec<String> {
        let lines: Vec<String> = text.lines().map(String::from).collect();
        named(&lines, |name| name == "PG_MAJOR").0
    }

    #[test]
    fn finds_what_a_program_asks_for() {
        let text = "Error: Database is uninitialized and superuser password is not specified.
       You must specify POSTGRES_PASSWORD to a non-empty value for the
       superuser. For example, \"-e POSTGRES_PASSWORD=password\" on \"docker run\".

       You may also use \"POSTGRES_HOST_AUTH_METHOD=trust\" to allow all
       connections without a password. This is *not* recommended.

       Set PG_MAJOR as you like.";
        assert_eq!(found(text), ["POSTGRES_PASSWORD", "POSTGRES_HOST_AUTH_METHOD"]);
        assert_eq!(
            found(
                "Database is uninitialized and password option is not specified\n    You need to specify one of the following as an environment variable:\n    - MYSQL_ROOT_PASSWORD\n    - MYSQL_ALLOW_EMPTY_PASSWORD\n    - MYSQL_RANDOM_ROOT_PASSWORD"
            ),
            ["MYSQL_ROOT_PASSWORD", "MYSQL_ALLOW_EMPTY_PASSWORD", "MYSQL_RANDOM_ROOT_PASSWORD"]
        );
        assert_eq!(
            found(
                "You need to define the APP_EMAIL and APP_PASSWORD or APP_PASSWORD_FILE environment variables."
            ),
            ["APP_EMAIL", "APP_PASSWORD"]
        );
        assert_eq!(found("KeyError: missing 'DATABASE_URL'"), ["DATABASE_URL"]);
    }

    #[test]
    fn leaves_out_what_is_no_variable() {
        assert_eq!(found("code: 'MODULE_NOT_FOUND',\nrequired by /app"), [""; 0]);
        assert_eq!(found("ERR_MODULE_NOT_FOUND must set"), [""; 0]);
        assert_eq!(found("FATAL ERROR: this must not happen"), [""; 0]);
        assert_eq!(found("HTTP_PROXY is http://proxy"), [""; 0]);
    }

    #[test]
    fn says_where_it_is_named() {
        let lines = ["You must set A_KEY".to_string(), "to run".into(), "A_KEY=x".into()];
        assert_eq!(named(&lines, |_| false).1, ["You must set A_KEY", "A_KEY=x"]);
    }
}
