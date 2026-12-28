//! Lists that can go on: after each change, there is a new one.

use super::answer::{Result, json, lines};
use super::operations::Operations;
use crate::docker::{self, Client};
use futures::future::{Either, FutureExt, select};
use futures::stream::StreamExt;
use serde::Serialize;
use serde_json::Value;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_core::Response;

/// Changes often come together, for example when a project stops.
const PAUSE: Duration = Duration::from_millis(100);

/// Answers with a list. If this `goes_on`, there is another one as soon as an operation or an event
/// has changed it. `filters` say which events of the Docker can do that.
pub async fn list<T, F>(
    docker: Client,
    operations: Rc<Operations>,
    filters: Value,
    goes_on: bool,
    make: impl Fn() -> F + 'static,
) -> Result<Response>
where
    T: Serialize + PartialEq + 'static,
    F: Future<Output = docker::Result<T>> + 'static,
{
    if !goes_on {
        return Ok(json(200, &make().await?));
    }
    // The events begin before the first list, so that nothing gets lost in between.
    let mut events = docker.events(filters, None, None).await?;
    let mut version = operations.version();
    let mut list = make().await?;
    Ok(lines(move |mut reader| async move {
        reader.send(&list).await;
        loop {
            let change = pin!(operations.change(version));
            if let Either::Left((None | Some(Err(_)), _)) = select(events.next(), change).await {
                return;
            }
            docker.sleep(PAUSE).await;
            while let Some(Some(Ok(_))) = events.next().now_or_never() {}
            version = operations.version();
            let Ok(next) = make().await else { return };
            if next != list {
                reader.send(&next).await;
                list = next;
            }
        }
    }))
}
