//! `restart` and `deploy.restart_policy` are two ways to write the same thing.

use crate::path::Path;
use crate::problem::Problem;
use crate::value::{Node, Value};

/// The policy with this name in `restart` or in `condition`.
fn policy(name: &str) -> Option<&str> {
    match name {
        "no" | "none" => Some("no"),
        "always" | "any" => Some("always"),
        "on-failure" | "unless-stopped" => Some(name),
        _ => None,
    }
}

/// The policy that both together stand for, and whether they contradict each other. Nothing if
/// there is no policy, or if a value makes no sense.
fn together(restart: &str, condition: &str, attempts: Option<u64>) -> Option<(String, bool)> {
    let (restart_name, count) = match restart.split_once(':') {
        Some((name, count)) => (name, Some(count.parse::<u64>().ok()?)),
        None => (restart, None),
    };
    let mut count = count;
    let mut conflict = false;
    let mut name = if restart.is_empty() { "" } else { policy(restart_name)? };
    if !condition.is_empty() {
        let condition = policy(condition)?;
        if !name.is_empty() && name != condition {
            conflict = true;
            count = None;
        }
        name = condition;
    }
    match attempts {
        Some(attempts) if name == "on-failure" => {
            conflict |= count.is_some_and(|count| count != attempts);
            count = Some(attempts);
        }
        Some(1..) if !restart.is_empty() => conflict = true,
        Some(1..) if !name.is_empty() => return None,
        _ => {}
    }
    if name.is_empty() {
        return None;
    }
    let count = count.map(|count| format!(":{count}")).unwrap_or_default();
    Some((format!("{name}{count}"), conflict))
}

/// Writes the policy of `deploy.restart_policy` into `restart`. Returns a warning if they differ.
pub fn carry_policy(name: &str, service: &mut Node) -> Option<Problem> {
    let policy = service.get("deploy")?.get("restart_policy")?;
    let span = policy.span;
    let attempts = match policy.get("max_attempts").map(|node| &node.value) {
        None | Some(Value::Null) => None,
        Some(Value::Int(count)) => Some(u64::try_from(*count).ok()?),
        Some(Value::Big(count)) => Some(*count),
        Some(Value::Float(count)) if *count >= 0.0 && count.fract() == 0.0 => Some(*count as u64),
        Some(Value::Text(count)) => Some(count.parse().ok()?),
        Some(_) => return None,
    };
    let condition = policy.text_of("condition").unwrap_or_default().to_string();
    let restart = service.text_of("restart").unwrap_or_default().to_string();
    let (merged, conflict) = together(&restart, &condition, attempts)?;
    let warning = conflict.then(|| {
        let condition = (!condition.is_empty()).then(|| format!("condition: {condition}"));
        let attempts = attempts.map(|count| format!("max_attempts: {count}"));
        let policy: Vec<String> = condition.into_iter().chain(attempts).collect();
        let message = format!(
            "services.{name}: 'restart' ({restart}) and 'deploy.restart_policy' ({}) disagree: \
             'deploy.restart_policy' takes precedence, the restart policy is {merged}",
            policy.join(", ")
        );
        let path = Path::of("services").key(name).key("deploy").key("restart_policy");
        Problem::warning(message).at(span).field(&path)
    });
    service.map_mut()?.insert("restart", Node::new(merged, span));
    warning
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_policies_together() {
        let cases = [
            (("", "any", None), Some(("always", false))),
            (("", "on-failure", Some(3)), Some(("on-failure:3", false))),
            (("on-failure:2", "", Some(3)), Some(("on-failure:3", true))),
            (("on-failure:2", "none", None), Some(("no", true))),
            (("always", "", Some(3)), Some(("always", true))),
            (("always", "", Some(0)), Some(("always", false))),
            (("", "any", Some(3)), None),
            (("", "", Some(3)), None),
            (("sometimes", "any", None), None),
            (("on-failure:x", "any", None), None),
        ];
        for ((restart, condition, attempts), expected) in cases {
            let expected = expected.map(|(name, conflict)| (name.to_string(), conflict));
            assert_eq!(together(restart, condition, attempts), expected, "{restart} {condition}");
        }
    }
}
