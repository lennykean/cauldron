//! Files from the web, for `ADD https://…`. Each of them is a layer of its own that a step copies
//! from, and that stays in the cache.

use super::files::{digest, hex};
use super::steps::{Made, Making, Snapshot, VERSION};
use super::{Build, Failure};
use crate::api::ApiError;
use crate::host::{Bytes, Runtime};
use crate::{Host, Time, tar};
use futures::future;
use futures::stream::{self, StreamExt};
use sha2::{Digest, Sha256};
use std::cell::RefCell;
use std::rc::Rc;
use wci_dockerfile::plan::Download;

impl<H: Host> Build<H> {
    /// Asks for a file. Whoever comes first starts the download, and the others wait for the same
    /// result.
    pub(super) fn download(self: &Rc<Self>, file: &Download) -> Making<H> {
        if let Some(making) = self.downloads.borrow().get(file) {
            return making.clone();
        }
        let (build, wanted) = (self.clone(), file.clone());
        let making = self.start(async move { build.stop.or(build.fetch(&wanted)).await });
        self.downloads.borrow_mut().insert(file.clone(), making.clone());
        making
    }

    async fn fetch(self: &Rc<Self>, file: &Download) -> Result<Rc<Snapshot<H>>, Failure> {
        let Download { url, name, checksum } = file;
        let key = |version: &str| digest(&format!("{VERSION} download {url} {name} {version}"));
        let find = |version: &str| {
            let done = self.find(&[key(version)], Time::NEVER)?;
            let made = Made { layer: done.layer, step: Some((done.record, done.created)) };
            Some(Snapshot::new(vec![Rc::new(made)], None))
        };
        let runtime = self.engine.host.runtime();
        // With a checksum, it does not matter what the server has now.
        if let Some(known) = find(checksum).filter(|_| !checksum.is_empty()) {
            return Ok(known);
        }
        // Without one, the server can say that the file is still the one from last time.
        if checksum.is_empty()
            && find("").is_some()
            && let Ok(answer) = runtime.download(url, false).await
            && let Some(known) = answer.etag.and_then(|etag| find(&etag))
        {
            return Ok(known);
        }

        let answer = runtime.download(url, true).await.map_err(ApiError::from)?;
        if !(200..400).contains(&answer.status) {
            let message = format!("{url}: invalid response status {}", answer.status);
            return Err(ApiError::invalid(message).into());
        }
        let entry = tar::Entry {
            path: name.clone(),
            mode: 0o600,
            size: answer.size,
            modified: answer.modified.unwrap_or_default().saturating_mul(1_000_000),
            ..tar::Entry::default()
        };
        let sum = Rc::new(RefCell::new(Sha256::new()));
        let layer = self.add_layer(archive(&entry, answer.data, sum.clone())).await?;
        let sum = format!("sha256:{}", hex(&sum.take().finalize()));
        if !checksum.is_empty() && *checksum != sum {
            return Err(ApiError::invalid(format!("digest mismatch {sum}: {checksum}")).into());
        }
        let versions = ["".into(), sum].into_iter().chain(answer.etag);
        let keys = versions.map(|version| key(&version)).collect();
        let description = format!("http url {url}");
        let (id, record) =
            self.engine.remember_layer(keys, description, Vec::new(), layer.clone()).await?;
        self.temporary.hold(&id);
        let made = Made { layer, step: Some((id, record.created)) };
        Ok(Snapshot::new(vec![Rc::new(made)], None))
    }
}

/// An archive with one file, whose bytes also go into `sum`.
fn archive(entry: &tar::Entry, data: Bytes, sum: Rc<RefCell<Sha256>>) -> Bytes {
    let size = entry.size;
    let done = Rc::new(RefCell::new(0));
    let count = done.clone();
    let data = data.map(move |piece| {
        let piece = piece?;
        *count.borrow_mut() += piece.len() as u64;
        if *count.borrow() > size {
            return Err(format!("the server has sent more than {size} bytes"));
        }
        sum.borrow_mut().update(&piece);
        Ok(piece)
    });
    let end = stream::once(async move {
        match *done.borrow() {
            done if done == size => Ok([&tar::fill_up(size)[..], &tar::END].concat()),
            done => Err(format!("the connection ended after {done} of {size} bytes")),
        }
    });
    let start = stream::once(future::ready(Ok(tar::header(entry))));
    start.chain(data).chain(end).boxed_local()
}
