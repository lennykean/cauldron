//! `docker search`.

use crate::api::{ApiError, Response, Result};
use crate::host::{FoundImage, ImageError, ImageStore};
use crate::images::failed;
use crate::query::Query;
use crate::{Engine, Host};
use serde_json::json;

const DEFAULT_LIMIT: u32 = 25;
const LARGEST_LIMIT: u32 = 100;
const DOCKER_HUB: &str = "docker.io";

impl<H: Host> Engine<H> {
    pub(crate) async fn search_images(&self, query: &Query) -> Result<Response> {
        let limit = match query.number("limit")?.unwrap_or(0) {
            0 => DEFAULT_LIMIT,
            limit if limit <= LARGEST_LIMIT => limit,
            limit => {
                return Err(ApiError::invalid(format!(
                    "limit {limit} is outside the range of [1, {LARGEST_LIMIT}]"
                )));
            }
        };
        let filters = query.filters(&["is-automated", "is-official", "stars"])?;
        filters.validate("stars", "a number", |stars| stars.parse::<u64>().is_ok())?;
        for name in ["is-automated", "is-official"] {
            filters.validate(name, "true or false", |text| is_yes(text).is_some())?;
        }
        let term = query.text("term").unwrap_or_default().trim();
        if term.is_empty() {
            return Err(ApiError::invalid("a search needs a word"));
        }
        let (registry, word) = split(term);
        let found =
            self.host.images().search(registry, word, limit).await.map_err(
                |error| match error {
                    // It is no mistake of the engine that nobody can be reached.
                    ImageError::Failed(message) => ApiError::unavailable(message),
                    error => failed(error),
                },
            )?;
        let fits = |image: &&FoundImage| {
            filters.get("stars").iter().all(|least| least.parse().is_ok_and(|n: u64| image.stars >= n))
                && filters.get("is-official").iter().all(|text| is_yes(text) == Some(image.is_official))
                // Docker Hub does not say this about any image any more.
                && filters.get("is-automated").iter().all(|text| is_yes(text) == Some(false))
        };
        let describe = |image: &FoundImage| {
            // Those of other registries need their whole name for a pull.
            let name = match registry {
                DOCKER_HUB => image.name.clone(),
                _ => format!("{registry}/{}", image.name),
            };
            json!({
                "name": name,
                "description": image.description,
                "star_count": image.stars,
                "is_official": image.is_official,
                "is_automated": false,
            })
        };
        let list: Vec<_> = found.iter().filter(fits).map(describe).collect();
        Ok(Response::json(200, &list))
    }
}

/// As Go reads it.
fn is_yes(text: &str) -> Option<bool> {
    match text {
        "1" | "t" | "T" | "true" | "TRUE" | "True" => Some(true),
        "0" | "f" | "F" | "false" | "FALSE" | "False" => Some(false),
        _ => None,
    }
}

/// `quay.io/redis` searches at `quay.io`, and `docker.io/library/redis` for `redis`.
fn split(term: &str) -> (&str, &str) {
    let (registry, word) = match term.split_once('/') {
        Some((first, rest)) if first == "localhost" || first.contains(['.', ':']) => (first, rest),
        _ => (DOCKER_HUB, term),
    };
    match registry {
        "docker.io" | "index.docker.io" => {
            (DOCKER_HUB, word.strip_prefix("library/").unwrap_or(word))
        }
        _ => (registry, word),
    }
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn knows_where_to_search() {
        assert_eq!(split("redis"), ("docker.io", "redis"));
        assert_eq!(split("bitnami/redis"), ("docker.io", "bitnami/redis"));
        assert_eq!(split("docker.io/library/redis"), ("docker.io", "redis"));
        assert_eq!(split("localhost:5000/shop"), ("localhost:5000", "shop"));
    }
}
