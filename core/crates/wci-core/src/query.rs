//! The parameters after the `?`, and Docker's filters.

use crate::api::{ApiError, Result};
use regex_lite::Regex;
use serde_json::Value;
use std::collections::BTreeMap;
use wci_api::Time;

#[derive(Debug, Default)]
pub(crate) struct Query(BTreeMap<String, Vec<String>>);

/// Clients send these once for each value.
const REPEATED: [&str; 5] = ["names", "type", "changes", "t", "extrahosts"];

impl Query {
    /// `allowed` are the parameters that the endpoint knows. Any other one is refused, unless it is
    /// empty or 0: some clients send all parameters that they know.
    pub fn parse(text: &str, endpoint: &str, allowed: &[&str]) -> Result<Self> {
        let mut parameters = BTreeMap::<String, Vec<String>>::new();
        for pair in text.split('&').filter(|pair| !pair.is_empty()) {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            // Only here does a plus sign stand for a space.
            let (name, value) =
                (decode(&name.replace('+', " "))?, decode(&value.replace('+', " "))?);
            if !allowed.contains(&name.as_str()) {
                if is_true(&value) {
                    return Err(ApiError::invalid(format!(
                        "The parameter {name} is not supported for {endpoint}"
                    )));
                }
                continue;
            }
            if parameters.contains_key(&name) && !REPEATED.contains(&name.as_str()) {
                return Err(ApiError::invalid(format!("The parameter {name} is there twice")));
            }
            parameters.entry(name).or_default().push(value);
        }
        Ok(Query(parameters))
    }

    /// `None` if the parameter is missing or empty.
    pub fn text(&self, name: &str) -> Option<&str> {
        self.all(name).first().map(String::as_str).filter(|value| !value.is_empty())
    }

    pub fn all(&self, name: &str) -> &[String] {
        self.0.get(name).map_or(&[], Vec::as_slice)
    }

    pub fn flag(&self, name: &str) -> bool {
        self.all(name).first().is_some_and(|value| is_true(value))
    }

    pub fn number<T: std::str::FromStr>(&self, name: &str) -> Result<Option<T>> {
        let Some(text) = self.text(name) else { return Ok(None) };
        text.parse()
            .map(Some)
            .map_err(|_| ApiError::invalid(format!("invalid value for \"{name}\": \"{text}\"")))
    }

    /// Reads `platform` where newer clients send an object: `{"os": "linux", "architecture":
    /// "arm64", "variant": "v8"}`. Returns it as `linux/arm64/v8`.
    pub fn platform(&self) -> Result<Option<String>> {
        let Some(text) = self.text("platform") else { return Ok(None) };
        let platform: BTreeMap<String, Value> = serde_json::from_str(text)
            .map_err(|error| ApiError::invalid(format!("failed to parse platform: {error}")))?;
        let part = |name: &str| platform.get(name).and_then(Value::as_str).unwrap_or_default();
        let (os, architecture, variant) = (part("os"), part("architecture"), part("variant"));
        if os.is_empty() || architecture.is_empty() {
            return Err(ApiError::invalid("both OS and Architecture must be provided"));
        }
        let separator = if variant.is_empty() { "" } else { "/" };
        Ok(Some(format!("{os}/{architecture}{separator}{variant}")))
    }

    /// Reads `filters`. Clients send `{"label": ["a"]}` or, in an older format,
    /// `{"label": {"a": true}}`.
    pub fn filters(&self, allowed: &[&str]) -> Result<Filters> {
        let Some(text) = self.text("filters") else { return Ok(Filters::default()) };
        let invalid = || ApiError::invalid("The filters are not valid");
        let given: BTreeMap<String, Value> = serde_json::from_str(text).map_err(|_| invalid())?;
        let mut filters = BTreeMap::new();
        for (name, values) in given {
            if !allowed.contains(&name.as_str()) {
                return Err(ApiError::invalid(format!("invalid filter '{name}'")));
            }
            let values: Vec<String> = match values {
                Value::Array(values) => values
                    .into_iter()
                    .map(|value| value.as_str().map(str::to_owned).ok_or_else(invalid))
                    .collect::<Result<_>>()?,
                Value::Object(values) => values
                    .into_iter()
                    .filter(|(_, wanted)| wanted.as_bool() == Some(true))
                    .map(|(value, _)| value)
                    .collect(),
                _ => return Err(invalid()),
            };
            if !values.is_empty() {
                filters.insert(name, values);
            }
        }
        Ok(Filters(filters))
    }
}

/// What Docker takes for yes: everything except these.
fn is_true(value: &str) -> bool {
    !matches!(value.trim().to_ascii_lowercase().as_str(), "" | "0" | "no" | "false" | "none")
}

/// Turns `%2F` back into `/`.
pub(crate) fn decode(text: &str) -> Result<String> {
    let invalid = || ApiError::invalid(format!("{text} is not encoded correctly"));
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        bytes.push(match byte {
            b'%' => {
                let mut digit = || (rest.next()? as char).to_digit(16);
                let (high, low) = (digit().ok_or_else(invalid)?, digit().ok_or_else(invalid)?);
                (high * 16 + low) as u8
            }
            other => other,
        });
    }
    String::from_utf8(bytes).map_err(|_| invalid())
}

/// An object has to pass every filter, and to pass a filter, one of its values is enough. Only
/// labels are different: there, all values have to match.
#[derive(Debug, Default)]
pub(crate) struct Filters(BTreeMap<String, Vec<String>>);

impl Filters {
    pub fn get(&self, name: &str) -> &[String] {
        self.0.get(name).map_or(&[], Vec::as_slice)
    }

    pub fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    /// Whether one of the filter's values passes `check`. Also true if there is no such filter.
    pub fn any(&self, name: &str, check: impl Fn(&str) -> bool) -> bool {
        self.0.get(name).is_none_or(|values| values.iter().any(|value| check(value)))
    }

    /// Docker reads the filters `name` and `id` as regular expressions: `^web$` finds only `web`,
    /// and `web` also finds `my-web-server`.
    pub fn matches(&self, name: &str, text: &str) -> bool {
        self.any(name, |value| {
            value == text || Regex::new(value).is_ok_and(|pattern| pattern.is_match(text))
        })
    }

    /// For the filter `label`, with values such as `app` or `app=web`.
    pub fn labels(&self, labels: &BTreeMap<String, String>) -> bool {
        self.get("label").iter().all(|wanted| has_label(labels, wanted))
    }

    /// Whether `prune` may remove an object that was created at this time. Besides `label`, there is
    /// `label!` for labels that keep it, and `until`.
    pub fn allows_prune(
        &self,
        labels: &BTreeMap<String, String>,
        created: Time,
        now: Time,
    ) -> bool {
        self.labels(labels)
            && !self.get("label!").iter().any(|unwanted| has_label(labels, unwanted))
            && self.any("until", |until| {
                Time::parse_relative(until, now).is_some_and(|until| created < until)
            })
    }

    /// Refuses all values but these, in Docker's words.
    pub fn one_of(&self, name: &str, what: &str, choices: &[&str]) -> Result<()> {
        match self.get(name).iter().find(|value| !choices.contains(&value.as_str())) {
            Some(value) => Err(ApiError::invalid(format!(
                "invalid filter '{name}={value}': invalid value for {what} ({value}): must be one of {}",
                choices.join(", ")
            ))),
            None => Ok(()),
        }
    }

    /// Refuses values that `check` does not accept, because such a filter would never find anything.
    pub fn validate(&self, name: &str, expected: &str, check: impl Fn(&str) -> bool) -> Result<()> {
        match self.get(name).iter().find(|value| !check(value)) {
            Some(value) => Err(ApiError::invalid(format!(
                "invalid filter '{name}={value}': it must be {expected}"
            ))),
            None => Ok(()),
        }
    }
}

/// `wanted` is `app` or `app=web`.
fn has_label(labels: &BTreeMap<String, String>, wanted: &str) -> bool {
    match wanted.split_once('=') {
        Some((name, value)) => labels.get(name).is_some_and(|label| label == value),
        None => labels.contains_key(wanted),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Result<Query> {
        Query::parse(text, "GET /x", &["all", "filters", "t"])
    }

    #[test]
    fn reads_parameters() {
        let query = parse("all=1&t=a%2Fb+c").unwrap();
        assert!(query.flag("all"));
        assert_eq!(query.text("t"), Some("a/b c"));
        for no in ["all=0", "all=False", "all=no", "all=none", "all=", "all", ""] {
            assert!(!parse(no).unwrap().flag("all"), "{no}");
        }
        assert!(parse("all=maybe").unwrap().flag("all"), "as in Docker");
    }

    #[test]
    fn refuses_what_it_does_not_know() {
        let error = parse("size=1").unwrap_err();
        assert_eq!(error.message, "The parameter size is not supported for GET /x");
        assert!(parse("size=0&size=&manifests=false").is_ok(), "these change nothing");
        assert!(parse("all=1&all=0").is_err());
        assert!(parse("t=%zz").is_err());
        assert!(parse("t=%ff").is_err());
    }

    #[test]
    fn reads_filters_in_both_formats() {
        for text in [r#"{"label":["a","b=c"]}"#, r#"{"label":{"a":true,"b=c":true}}"#] {
            let query = Query(BTreeMap::from([("filters".into(), vec![text.into()])]));
            assert_eq!(query.filters(&["label"]).unwrap().get("label"), ["a", "b=c"]);
        }
        let query = Query(BTreeMap::from([("filters".into(), vec![r#"{"foo":["a"]}"#.into()])]));
        assert_eq!(query.filters(&["label"]).unwrap_err().message, "invalid filter 'foo'");
    }

    #[test]
    fn filters_match_like_dockers() {
        let filters = |name: &str, values: &[&str]| {
            Filters(BTreeMap::from([(
                name.to_owned(),
                values.iter().map(|value| value.to_string()).collect(),
            )]))
        };
        assert!(filters("name", &["we"]).matches("name", "web"));
        assert!(filters("name", &["^/web$", "^web$"]).matches("name", "web"));
        assert!(!filters("name", &["^web$"]).matches("name", "web2"));
        assert!(filters("name", &["("]).matches("name", "("), "not a valid pattern, but equal");
        let labels = BTreeMap::from([("app".to_owned(), "web".to_owned())]);
        assert!(filters("label", &["app"]).labels(&labels));
        assert!(filters("label", &["app=web", "app"]).labels(&labels));
        assert!(!filters("label", &["app=web", "other"]).labels(&labels));
    }
}
