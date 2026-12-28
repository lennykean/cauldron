//! Does something with every service of a project, in the order in which they depend on each other.

use crate::docker::{Result, failure};
use crate::project::Project;
use futures::stream::{FuturesUnordered, StreamExt};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Order {
    /// A service comes after the ones that it depends on.
    Start,
    /// The other way round.
    Stop,
}

/// Visits several services at the same time if they do not depend on each other. The first error ends
/// it.
pub async fn each_service<'p, F: Future<Output = Result<()>>>(
    project: &'p Project,
    order: Order,
    visit: impl Fn(&'p str) -> F,
) -> Result<()> {
    in_order(befores(project, order)?, visit).await
}

/// The same for any services. `before` has for each one those that have to be visited before it.
pub async fn in_order<'p, F: Future<Output = Result<()>>>(
    mut before: BTreeMap<&'p str, BTreeSet<&'p str>>,
    visit: impl Fn(&'p str) -> F,
) -> Result<()> {
    let mut running = FuturesUnordered::new();
    loop {
        let ready: Vec<&str> =
            before.iter().filter(|(_, before)| before.is_empty()).map(|(name, _)| *name).collect();
        for name in ready {
            before.remove(name);
            let visit = visit(name);
            running.push(async move { visit.await.map(|()| name) });
        }
        let Some(result) = running.next().await else { return Ok(()) };
        let done = result?;
        for others in before.values_mut() {
            others.remove(done);
        }
    }
}

/// For each service the ones that have to be visited before it.
fn befores(project: &Project, order: Order) -> Result<BTreeMap<&str, BTreeSet<&str>>> {
    let names = project.services.keys().map(String::as_str);
    let mut before: BTreeMap<&str, BTreeSet<&str>> =
        names.map(|name| (name, BTreeSet::new())).collect();
    for (name, service) in &project.services {
        for (other, dependency) in service.dependencies() {
            if !project.services.contains_key(other) {
                if !dependency.required.0 {
                    continue;
                }
                let Some(disabled) = project.disabled_services.get(other) else {
                    return Err(failure(format!("could not find {other}: not found")));
                };
                return Err(failure(format!(
                    "service {other} is required by {name} but is disabled. Can be enabled by \
                     profiles [{}]",
                    disabled.profiles.join(" ")
                )));
            }
            let (first, second) = match order {
                Order::Start => (other, name),
                Order::Stop => (name, other),
            };
            before.get_mut(second.as_str()).expect("it is there").insert(first);
        }
    }
    Ok(before)
}
