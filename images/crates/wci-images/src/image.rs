//! Opens the files of images, containers and volumes. The names of the stores are in
//! `docs/machine.md`.

use crate::storage::read_all;
use crate::{Access, Digest, Result, Storage};
use std::future::poll_fn;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use wci_files::{ImageFs, Options, State, Stores, Tree};

/// The store with a layer's tar archive.
pub fn archive_name(layer: &Digest) -> String {
    format!("layer-{}.tar", layer.hex())
}

/// The store with the index of an image's files.
pub fn index_name(image: &Digest) -> String {
    format!("image-{}.index", image.hex())
}

/// Opens the files of an image. Its ID is the digest of its config.
pub async fn open<S: Storage>(storage: &S, image: &Digest) -> Result<ImageFs<S::Store>> {
    let index = storage.open(&index_name(image), Access::Read).await?;
    let tree = Tree::open(read_all(&index)?)?;
    // Opening a file takes several milliseconds in Chrome, so this opens all of them at once.
    let layers = tree.layers().iter().map(|&layer| {
        let name = archive_name(&layer.into());
        async move { storage.open(&name, Access::Read).await }
    });
    let layers = all(layers.collect()).await.into_iter().collect::<Result<_>>()?;
    Ok(ImageFs::new(tree, layers))
}

/// Files that can change, with an ordinary lock around them.
pub type StoredFiles<S> = wci_files::StoredFiles<S, Mutex<State<S>>>;

/// Opens the root file system of a container. It is created if it does not exist yet, and then
/// contains the image's files. `options.image` is filled in here.
pub async fn open_container<S: Storage>(
    storage: &S,
    id: &str,
    image: &Digest,
    options: Options<S::Store>,
) -> Result<StoredFiles<S::Store>> {
    let image = Some(open(storage, image).await?);
    let options = Options { image: image.map(Arc::new), ..options };
    open_files(storage, &format!("container-{id}"), options).await
}

/// Opens a volume, or creates an empty one.
pub async fn open_volume<S: Storage>(
    storage: &S,
    name: &str,
    options: Options<S::Store>,
) -> Result<StoredFiles<S::Store>> {
    open_files(storage, &format!("volume-{name}"), options).await
}

async fn open_files<S: Storage>(
    storage: &S,
    name: &str,
    options: Options<S::Store>,
) -> Result<StoredFiles<S::Store>> {
    let data = storage.open(&format!("{name}.data"), Access::Write).await?;
    let index = storage.open(&format!("{name}.index"), Access::Write).await?;
    Ok(StoredFiles::open(Stores { data, index }, options)?)
}

/// Waits for several futures at the same time.
async fn all<F: Future>(futures: Vec<F>) -> Vec<F::Output> {
    let mut futures: Vec<_> = futures.into_iter().map(Box::pin).collect();
    let mut results: Vec<_> = futures.iter().map(|_| None).collect();
    poll_fn(|context| {
        for (future, result) in futures.iter_mut().zip(&mut results) {
            if result.is_none()
                && let Poll::Ready(value) = future.as_mut().poll(context)
            {
                *result = Some(value);
            }
        }
        if results.iter().all(Option::is_some) { Poll::Ready(()) } else { Poll::Pending }
    })
    .await;
    results.into_iter().flatten().collect()
}
