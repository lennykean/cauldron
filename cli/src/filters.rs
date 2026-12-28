//! What `--filter` has collected, as the engine wants it.

use crate::json::{Json, Map, json};

#[derive(Clone, Debug, Default)]
pub struct Filters(Map<String, Json>);

impl Filters {
    /// From `name=value`. Several values with one name are alternatives.
    pub fn from(values: &[String]) -> Filters {
        let mut filters = Filters::default();
        for value in values {
            if let Some((name, value)) = value.split_once('=') {
                filters.add(name, value);
            }
        }
        filters
    }

    pub fn add(&mut self, name: &str, value: &str) {
        let values = self.0.entry(name).or_insert_with(|| json!({}));
        if let Some(values) = values.as_object_mut() {
            values.insert(value.into(), true.into());
        }
    }

    pub fn has(&self, name: &str, value: &str) -> bool {
        self.0.get(name).is_some_and(|values| values.get(value).is_some())
    }

    pub fn has_name(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    pub fn values(&self, name: &str) -> Vec<&str> {
        let values = self.0.get(name).and_then(Json::as_object);
        values.into_iter().flatten().map(|(value, _)| value.as_str()).collect()
    }

    /// Nothing if there are no filters.
    pub fn json(&self) -> String {
        if self.0.is_empty() {
            return String::new();
        }
        let mut sorted: Vec<_> = self.0.iter().collect();
        sorted.sort_by(|a, b| a.0.cmp(b.0));
        let sorted: Map<String, Json> =
            sorted.into_iter().map(|(name, values)| (name.clone(), values.clone())).collect();
        Json::from(sorted).to_string()
    }
}
