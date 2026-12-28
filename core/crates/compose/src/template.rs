//! Variables in texts: `$NAME`, `${NAME}`, and `${NAME:-default}` with its relatives.

/// Why a text with variables has no value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    /// A `${` without a name or without an end.
    Invalid,
    Required {
        variable: String,
        reason: String,
    },
}

/// Finds the value of a variable.
pub type Lookup<'a> = &'a dyn Fn(&str) -> Option<String>;

/// A variable that a text uses.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Variable {
    pub name: String,
    pub required: bool,
    pub default: String,
    /// What takes its place if the variable is set.
    pub alternative: String,
}

enum Part<'a> {
    Text(&'a str),
    Name(&'a str),
    /// Name, operator and what follows the operator.
    Rule(&'a str, &'a str, &'a str),
    Invalid,
}

/// A default can have variables with defaults. This goes into them with recursion, and a browser has
/// a small stack.
const DEEPEST: usize = 50;

/// Puts the values of variables in their places. Variables without a value are empty, and
/// `missing` gets their names.
pub fn substitute(
    text: &str,
    lookup: Lookup,
    missing: &mut Vec<String>,
) -> Result<String, Failure> {
    substitute_in(text, lookup, missing, DEEPEST)
}

/// `levels` is how much deeper this can go.
fn substitute_in(
    text: &str,
    lookup: Lookup,
    missing: &mut Vec<String>,
    levels: usize,
) -> Result<String, Failure> {
    let levels = levels.checked_sub(1).ok_or(Failure::Invalid)?;
    let mut result = String::with_capacity(text.len());
    for part in parts(text) {
        match part {
            Part::Text(text) => result.push_str(text),
            Part::Name(name) => match lookup(name) {
                Some(value) => result.push_str(&value),
                None => missing.push(name.into()),
            },
            Part::Rule(name, operator, argument) => {
                let value = lookup(name);
                let counts = match (&value, operator.starts_with(':')) {
                    (Some(value), true) => !value.is_empty(),
                    (value, _) => value.is_some(),
                };
                let use_argument = operator.ends_with('+') == counts;
                if !use_argument {
                    result.push_str(&value.unwrap_or_default());
                    continue;
                }
                let argument = substitute_in(argument, lookup, missing, levels)?;
                if operator.ends_with('?') {
                    return Err(Failure::Required { variable: name.into(), reason: argument });
                }
                result.push_str(&argument);
            }
            Part::Invalid => return Err(Failure::Invalid),
        }
    }
    Ok(result)
}

/// All variables of a text, also those in the defaults of others.
pub fn variables(text: &str) -> Vec<Variable> {
    variables_in(text, DEEPEST)
}

fn variables_in(text: &str, levels: usize) -> Vec<Variable> {
    let mut found = Vec::new();
    let Some(levels) = levels.checked_sub(1) else { return found };
    for part in parts(text) {
        match part {
            Part::Name(name) => found.push(Variable { name: name.into(), ..Variable::default() }),
            Part::Rule(name, operator, argument) => {
                let mut variable = Variable { name: name.into(), ..Variable::default() };
                match operator.trim_start_matches(':') {
                    "?" => variable.required = true,
                    "-" => variable.default = argument.into(),
                    _ => variable.alternative = argument.into(),
                }
                found.push(variable);
                found.extend(variables_in(argument, levels));
            }
            Part::Text(_) | Part::Invalid => {}
        }
    }
    found
}

/// No variable reaches into the next line.
fn parts(text: &str) -> impl Iterator<Item = Part<'_>> {
    text.split_inclusive('\n').flat_map(parts_of_line)
}

fn parts_of_line(line: &str) -> Vec<Part<'_>> {
    let mut parts = Vec::new();
    let mut rest = line;
    let end_of_braces = line.rfind('}').map_or(0, |last| last + 1);
    while let Some(start) = rest.find('$') {
        let after = &rest[start + 1..];
        let name = name(after);
        let (part, length) = if after.starts_with('$') {
            (Part::Text("$"), 2)
        } else if !name.is_empty() {
            (Part::Name(name), 1 + name.len())
        } else if after.starts_with('{') {
            let position = line.len() - rest.len() + start;
            let text = line.get(position..end_of_braces).unwrap_or_default();
            braces(text).unwrap_or((Part::Invalid, 2))
        } else {
            (Part::Text("$"), 1)
        };
        parts.push(Part::Text(&rest[..start]));
        parts.push(part);
        rest = &rest[start + length..];
    }
    parts.push(Part::Text(rest));
    parts
}

/// The name at the start of a text. Empty if there is none.
fn name(text: &str) -> &str {
    if text.starts_with(|c: char| c.is_ascii_digit()) {
        return "";
    }
    let end = text.find(|c: char| c != '_' && !c.is_ascii_alphanumeric()).unwrap_or(text.len());
    &text[..end]
}

/// Reads `${...}` at the start of a text, and tells how long it is. The text ends with the last
/// brace of its line.
fn braces(text: &str) -> Option<(Part<'_>, usize)> {
    let name = name(text.get(2..)?);
    let after = &text[2 + name.len()..];
    if name.is_empty() {
        return None;
    }
    if after.starts_with('}') {
        return Some((Part::Name(name), 3 + name.len()));
    }
    let length = if after.starts_with(':') { 2 } else { 1 };
    let operator = after.get(..length).filter(|text| text.ends_with(['-', '+', '?']))?;
    // If the braces inside do not match, the last one ends it.
    let end = matching_brace(text).unwrap_or(text.len() - 1);
    let argument = text.get(2 + name.len() + length..end)?;
    Some((Part::Rule(name, operator, argument), end + 1))
}

/// The brace that closes the first one. A brace directly behind an open one does not count.
fn matching_brace(text: &str) -> Option<usize> {
    let mut open = 0;
    let mut bytes = text.bytes().enumerate();
    while let Some((position, byte)) = bytes.next() {
        match byte {
            b'}' => {
                open -= 1;
                if open == 0 {
                    return Some(position);
                }
            }
            b'{' => {
                open += 1;
                bytes.next();
            }
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lookup(name: &str) -> Option<String> {
        match name {
            "FOO" => Some("first".into()),
            "BAR" => Some(String::new()),
            _ => None,
        }
    }

    #[test]
    fn puts_values_in_their_places() {
        let cases = [
            ("no variable", "no variable"),
            ("$FOO", "first"),
            ("ok ${FOO} $BAR.", "ok first ."),
            ("$$FOO $5 a$ $", "$FOO $5 a$ $"),
            ("${NONE:-x}${NONE-y}${BAR:-z}${BAR-no}", "xyz"),
            ("${FOO:+a}${FOO+b}${BAR:+no}${BAR+c}${NONE+no}", "abc"),
            ("${NONE:-${NONE2:-${FOO}}}", "first"),
            ("${NONE:-{x}}", "{x}"),
            ("${NONE:-a:-b} ${NONE:-}", "a:-b "),
            ("${NONE:-{\"a\": 1}} }", "{\"a\": 1} }"),
            ("${NONE:-{x} end", "{x end"),
            ("${FOO:?no}${BAR?no}", "first"),
            ("${foo:-a b}c", "a bc"),
        ];
        for (template, expected) in cases {
            let result = substitute(template, &lookup, &mut Vec::new());
            assert_eq!(result.as_deref(), Ok(expected), "{template}");
        }
    }

    #[test]
    fn explains_what_is_wrong() {
        for template in ["${", "${}", "${ A}", "${A", "${A b}", "${A:x}", "${1}", "${A:-b\n}"] {
            let result = substitute(template, &lookup, &mut Vec::new());
            assert_eq!(result, Err(Failure::Invalid), "{template}");
        }
        let required = |variable: &str, reason: &str| {
            Err(Failure::Required { variable: variable.into(), reason: reason.into() })
        };
        let mut missing = Vec::new();
        assert_eq!(
            substitute("${BAR:?set ${FOO}}", &lookup, &mut missing),
            required("BAR", "set first")
        );
        assert_eq!(substitute("${NONE?}", &lookup, &mut missing), required("NONE", ""));
        assert!(missing.is_empty());
        substitute("$X ${Y} ${Z:-$X}", &lookup, &mut missing).unwrap();
        assert_eq!(missing, ["X", "Y", "X"]);
    }

    #[test]
    fn lists_variables() {
        let found = variables("$A ${B:-b$C} ${D:?why} ${E+e} $$F");
        let names: Vec<_> = found.iter().map(|variable| variable.name.as_str()).collect();
        assert_eq!(names, ["A", "B", "C", "D", "E"]);
        assert_eq!(found[1].default, "b$C");
        assert!(found[3].required);
        assert_eq!(found[4].alternative, "e");
    }
}
