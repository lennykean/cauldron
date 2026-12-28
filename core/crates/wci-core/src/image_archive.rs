//! Images as archives: `docker save`, `docker load` and `docker import`.

use crate::api::{ApiError, JSON, RequestBody, Response, Result};
use crate::compression::decompress;
use crate::host::{Bytes, ImageStore, Layer};
use crate::image_file::ImageFile;
use crate::images::{StoredImage, failed, for_platform, image_name};
use crate::progress::{line, status};
use crate::query::Query;
use crate::tar::{self, Entry, Kind, Reader};
use crate::{Engine, Host};
use futures::lock::Mutex;
use futures::stream::{self, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::slice;
use wci_api::image_name::ImageName;
use wci_api::images::Progress;

/// The longest JSON file in an archive. The config of an image has its history, so it can be long.
const LONGEST_DOCUMENT: u64 = 16 << 20;
/// How long all texts and paths in an archive can be together, in bytes. They are in memory until it is
/// clear what belongs to which image, and a small file can unpack to very many of them.
const MOST_TEXT: usize = 64 << 20;
/// How much JSON is read to find the images, in bytes. A list can have itself in it, many times.
const MOST_READ: usize = 32 << 20;
/// Every tar archive has at least this many bytes. Anything shorter is not a layer.
const SHORTEST_LAYER: u64 = 1024;
/// `index.json` names a list for each image. Anything deeper than this makes no sense.
const DEEPEST_LIST: usize = 4;
const GZIP: &[u8] = &[0x1f, 0x8b];
const ZSTD: &[u8] = &[0x28, 0xb5, 0x2f, 0xfd];

pub(crate) fn digest(data: &[u8]) -> String {
    let digits: String = Sha256::digest(data).iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sha256:{digits}")
}

/// The path of something with this digest.
fn blob(digest: &str) -> String {
    format!("blobs/{}", digest.replace(':', "/"))
}

/// A file of an archive that is being written.
enum Content {
    Text(Vec<u8>),
    Layer(Layer),
}

impl<H: Host> Engine<H> {
    // --- docker save

    /// Writes images in the format that Docker uses since version 25. It has the files of both the
    /// older `docker save` and of the Open Container Initiative.
    pub(crate) fn save_images(&self, names: &[String], query: &Query) -> Result<Response> {
        let platform = query.platform()?;
        let mut images: Vec<(Rc<StoredImage>, Vec<ImageName>)> = Vec::new();
        for text in names {
            let image = for_platform(self.image_to_show(text)?, text, platform.as_deref())?;
            let name = ImageName::parse(text).ok().map(ImageName::or_latest);
            let name = name.filter(|name| self.names_of(&image).contains(&name.to_string()));
            match images.iter_mut().find(|(other, _)| other.id() == image.id()) {
                Some((_, names)) => names.extend(name),
                None => images.push((image, name.into_iter().collect())),
            }
        }

        let mut files = BTreeMap::new();
        let (mut manifests, mut old_manifests) = (Vec::new(), Vec::new());
        for (image, names) in &images {
            let config = image.image.config.clone().into_bytes();
            let layers = &image.image.layers;
            let manifest = json!({
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": {
                    "mediaType": "application/vnd.oci.image.config.v1+json",
                    "digest": image.id(),
                    "size": config.len(),
                },
                "layers": layers.iter().map(describe).collect::<Vec<_>>(),
            });
            let manifest = manifest.to_string().into_bytes();
            let description = |annotations: Option<Value>| {
                let mut description = json!({
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": digest(&manifest),
                    "size": manifest.len(),
                });
                if let Some(annotations) = annotations {
                    description["annotations"] = annotations;
                }
                description
            };
            if names.is_empty() {
                manifests.push(description(None));
            }
            for name in names {
                manifests.push(description(Some(json!({
                    "io.containerd.image.name": name.to_string(),
                    "org.opencontainers.image.ref.name": name.tag,
                }))));
            }
            let sources: BTreeMap<_, _> =
                layers.iter().map(|layer| (layer.digest.as_str(), describe(layer))).collect();
            old_manifests.push(json!({
                "Config": blob(image.id()),
                "RepoTags": names.iter().map(|name| name.short()).collect::<Vec<_>>(),
                "Layers": layers.iter().map(|layer| blob(&layer.digest)).collect::<Vec<_>>(),
                "LayerSources": sources,
            }));
            files.insert(blob(image.id()), Content::Text(config));
            files.insert(blob(&digest(&manifest)), Content::Text(manifest));
            for layer in layers {
                files.insert(blob(&layer.digest), Content::Layer(layer.clone()));
            }
            self.emit_image("save", image, image.id());
        }
        let index = json!({
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.index.v1+json",
            "manifests": manifests,
        });
        let mut document = |name: &str, value: Value| {
            files.insert(name.into(), Content::Text(value.to_string().into_bytes()));
        };
        document("index.json", index);
        document("manifest.json", Value::Array(old_manifests));
        document("oci-layout", json!({ "imageLayoutVersion": "1.0.0" }));
        Ok(Response::stream(200, "application/x-tar", self.write_archive_of(files)))
    }

    fn write_archive_of(&self, files: BTreeMap<String, Content>) -> Bytes {
        let folder = |path: &str| {
            let entry =
                Entry { path: path.into(), kind: Kind::Folder, mode: 0o755, ..Entry::default() };
            stream::iter([Ok(tar::header(&entry))]).boxed_local()
        };
        let folders = [folder("blobs/"), folder("blobs/sha256/")];
        let engine = self.clone();
        let files = stream::iter(files).then(move |(path, content)| {
            let engine = engine.clone();
            async move {
                let (size, data) = match content {
                    Content::Text(text) => {
                        (text.len() as u64, stream::iter([Ok(text)]).boxed_local())
                    }
                    Content::Layer(layer) => {
                        let data = engine.host.images().read_layer(&layer.digest).await;
                        let data = data.unwrap_or_else(|error| {
                            stream::iter([Err(error.message())]).boxed_local()
                        });
                        (layer.size, data)
                    }
                };
                let entry = Entry { path, mode: 0o644, size, ..Entry::default() };
                let start = stream::iter([Ok(tar::header(&entry))]);
                let end = stream::iter([Ok(tar::fill_up(size))]);
                start.chain(data).chain(end).boxed_local()
            }
        });
        let end = stream::iter([Ok(tar::END.to_vec())]).boxed_local();
        stream::iter(folders)
            .flatten()
            .chain(files.flatten())
            .chain(end)
            .filter(|piece| {
                let is_empty = piece.as_ref().is_ok_and(Vec::is_empty);
                std::future::ready(!is_empty)
            })
            .boxed_local()
    }

    // --- docker load

    /// `platform` is what the user has asked for. Without it, an image for the machine is the best.
    pub(crate) async fn load(
        &self,
        platform: Option<String>,
        body: RequestBody,
    ) -> Result<Response> {
        let _working = self.begin_work("Loading an image");
        let contents = self.read_archive_of(body).await?;
        let platforms = platform.as_ref().map_or(&self.machine.platforms[..], slice::from_ref);
        let mut text = Vec::new();
        for Description { config, layers, names } in contents.images(platforms)? {
            let file: ImageFile = serde_json::from_str(config)
                .map_err(|error| ApiError::invalid(format!("invalid image config: {error}")))?;
            if let Some(platform) = platform.as_ref().filter(|platform| !file.is_for(platform)) {
                let reason = format!("The archive has no image for {platform}");
                return Err(ApiError::not_found(reason));
            }
            for (at, (layer, expected)) in layers.iter().zip(&file.rootfs.diff_ids).enumerate() {
                if layer.digest != *expected {
                    return Err(ApiError::invalid(format!(
                        "invalid diffID for layer {at}: expected \"{expected}\", got \"{}\"",
                        layer.digest
                    )));
                }
            }
            if layers.len() != file.rootfs.diff_ids.len() {
                return Err(ApiError::invalid("invalid manifest, layers length mismatch"));
            }
            let image = self.host.images().add_image(config).await.map_err(failed)?;
            let image = self.mark_image(self.keep_image(image).0).await?;
            self.emit_image("load", &image, image.id());
            let names: Vec<_> =
                names.iter().map(|name| image_name(name, None)).collect::<Result<_>>()?;
            if names.is_empty() {
                text.extend(line(&output(format!("Loaded image ID: {}\n", image.id()))));
            }
            for name in names {
                self.name_image(image.id(), &name).await?;
                text.extend(line(&output(format!("Loaded image: {}\n", name.short()))));
            }
        }
        Ok(lines(text))
    }

    /// Gives the layers of an archive to the image store, and keeps everything else.
    async fn read_archive_of(&self, body: RequestBody) -> Result<Contents> {
        let reader = Rc::new(Mutex::new(Reader::new(decompress(body.stream()))));
        let mut contents = Contents::default();
        loop {
            let mut archive = reader.lock().await;
            let Some(entry) = archive.next().await.map_err(ApiError::invalid)? else { break };
            let path = clean(&entry.path);
            contents.add_text(path.len() + entry.target.len())?;
            match entry.kind {
                Kind::Link | Kind::HardLink => {
                    let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
                    let from = if entry.kind == Kind::Link { folder } else { "" };
                    let target = clean(&format!("{from}/{}", entry.target));
                    contents.links.insert(path, target);
                }
                Kind::File => {
                    // This says what it is.
                    let mut start = Vec::new();
                    while start.len() < ZSTD.len() {
                        let Some(piece) = archive.data().await.map_err(ApiError::invalid)? else {
                            break;
                        };
                        start.extend(piece);
                    }
                    let is_compressed = start.starts_with(GZIP) || start.starts_with(ZSTD);
                    let is_json = matches!(start.first(), Some(b'{' | b'['));
                    if !is_compressed && (is_json || entry.size < SHORTEST_LAYER) {
                        let rest = archive.all(LONGEST_DOCUMENT).await;
                        start.extend(rest.map_err(ApiError::invalid)?);
                        let text = String::from_utf8_lossy(&start).into_owned();
                        contents.add_text(text.len())?;
                        contents.documents.insert(path, text);
                    } else {
                        drop(archive);
                        let layer = rest_of_file(start, reader.clone());
                        let layer = self.host.images().add_layer(layer).await.map_err(failed)?;
                        contents.layers.insert(path, layer);
                    }
                }
                _ => {}
            }
        }
        Ok(contents)
    }

    // --- docker import

    /// Makes an image with one layer from any archive.
    pub(crate) async fn import(&self, query: &Query, body: RequestBody) -> Result<Response> {
        if query.text("fromSrc") != Some("-") {
            return Err(ApiError::invalid(
                "wci cannot download archives. Use a file, or a pipe: curl URL | docker import -",
            ));
        }
        let _working = self.begin_work("Importing an image");
        let name = match query.text("repo") {
            Some(repository) => Some(image_name(repository, query.text("tag"))?),
            None => None,
        };
        let layer =
            self.host.images().add_layer(body.stream()).await.map_err(failed).map_err(|error| {
                // Whatever the client has sent is its own mistake.
                ApiError::invalid(error.message)
            })?;
        let platform = query.text("platform").unwrap_or(&self.machine.platforms[0]);
        let mut parts = platform.trim_start_matches("linux/").split('/');
        let created = self.now().json();
        let comment = query.text("message").unwrap_or("Imported from -");
        let mut config = json!({
            "architecture": parts.next().unwrap_or_default(),
            "os": "linux",
            "created": created,
            "config": crate::commit::change(Default::default(), query.all("changes"))?,
            "rootfs": { "type": "layers", "diff_ids": [layer.digest] },
            "history": [{ "created": created, "comment": comment }],
        });
        if let Some(variant) = parts.next() {
            config["variant"] = variant.into();
        }
        let image = self.host.images().add_image(&config.to_string()).await.map_err(failed)?;
        let image = self.mark_image(self.keep_image(image).0).await?;
        if let Some(name) = name {
            self.name_image(image.id(), &name).await?;
        }
        self.emit_image("import", &image, image.id());
        Ok(lines(line(&status(image.id().into()))))
    }
}

fn lines(text: Vec<u8>) -> Response {
    Response::stream(200, JSON, stream::iter([Ok(text)]).boxed_local())
}

fn output(text: String) -> Progress {
    Progress { stream: Some(text), ..Progress::default() }
}

fn describe(layer: &Layer) -> Value {
    json!({
        "mediaType": "application/vnd.oci.image.layer.v1.tar",
        "digest": layer.digest,
        "size": layer.size,
    })
}

/// Goes on where somebody has stopped to read a file.
fn rest_of_file(start: Vec<u8>, reader: Rc<Mutex<Reader>>) -> Bytes {
    let rest = stream::unfold(reader, |reader| async move {
        let piece = reader.lock().await.data().await.transpose()?;
        Some((piece, reader))
    });
    stream::iter([Ok(start)]).chain(rest).boxed_local()
}

/// Takes `.`, `..` and slashes at the start out of a path.
fn clean(path: &str) -> String {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// What `docker load` finds in an archive, by the paths there.
#[derive(Default)]
struct Contents {
    documents: BTreeMap<String, String>,
    layers: BTreeMap<String, Layer>,
    /// Older archives have each layer only once, and links to it.
    links: BTreeMap<String, String>,
    /// How long all of this is, in bytes.
    text: usize,
    /// How much JSON was read, in bytes.
    read: Cell<usize>,
}

/// One image in an archive.
struct Description<'a> {
    config: &'a str,
    layers: Vec<Layer>,
    names: Vec<String>,
}

impl Contents {
    fn add_text(&mut self, length: usize) -> Result<()> {
        // Even an empty one needs some memory.
        self.text += length + 100;
        if self.text > MOST_TEXT {
            return Err(ApiError::invalid("The archive has too much text"));
        }
        Ok(())
    }

    /// `platforms` are the ones that the machine can run, the best one first.
    fn images(&self, platforms: &[String]) -> Result<Vec<Description<'_>>> {
        if self.documents.contains_key("manifest.json") {
            return self.images_from_docker();
        }
        if self.documents.contains_key("index.json") {
            return self.images_from_index(platforms);
        }
        Err(ApiError::invalid("This is not an archive from docker save: it has no manifest.json"))
    }

    fn images_from_docker(&self) -> Result<Vec<Description<'_>>> {
        let manifests = self.json("manifest.json")?;
        let manifests = manifests.as_array().into_iter().flatten();
        let describe = |manifest: &Value| {
            let layers = texts(&manifest["Layers"]);
            Ok(Description {
                config: self.document(manifest["Config"].as_str().unwrap_or_default())?,
                layers: layers.iter().map(|path| self.layer(path)).collect::<Result<_>>()?,
                names: texts(&manifest["RepoTags"]),
            })
        };
        manifests.map(describe).collect()
    }

    /// Follows the files of the Open Container Initiative.
    fn images_from_index(&self, platforms: &[String]) -> Result<Vec<Description<'_>>> {
        let index = self.json("index.json")?;
        let mut images: Vec<Description> = Vec::new();
        for entry in images_in(&index) {
            let mut image = self.best(entry, platforms, 0)?;
            image.names.extend(name_in(&entry["annotations"]));
            // `docker save` writes the same image once for each of its names.
            match images.iter_mut().find(|other| other.config == image.config) {
                Some(other) => other.names.extend(image.names),
                None => images.push(image),
            }
        }
        Ok(images)
    }

    /// An image can be a list with one image for each platform, and lists can contain lists. This
    /// returns the one for the best platform that has all of its parts in the archive.
    fn best(&self, entry: &Value, platforms: &[String], depth: usize) -> Result<Description<'_>> {
        let document = self.json(&blob(text(&entry["digest"])))?;
        if !document["manifests"].is_array() {
            let layers = document["layers"].as_array().into_iter().flatten();
            let layers = layers.map(|layer| self.layer(&blob(text(&layer["digest"]))));
            let config = self.document(&blob(text(&document["config"]["digest"])))?;
            return Ok(Description {
                config,
                layers: layers.collect::<Result<_>>()?,
                names: vec![],
            });
        }
        if depth == DEEPEST_LIST {
            return Err(ApiError::invalid("index.json is a list of lists of lists"));
        }
        let mut offers: Vec<_> = images_in(&document).collect();
        // The same as in a config: architecture, operating system and variant.
        let platform = |entry: &Value| -> ImageFile {
            serde_json::from_value(entry["platform"].clone()).unwrap_or_default()
        };
        offers.sort_by_cached_key(|entry| {
            let place = platforms.iter().position(|wanted| platform(entry).is_for(wanted));
            place.unwrap_or(usize::MAX)
        });
        let mut problem = None;
        for entry in offers {
            match self.best(entry, platforms, depth + 1) {
                Ok(image) => return Ok(image),
                // Users care about what the best one lacks.
                Err(error) => problem = problem.or(Some(error)),
            }
        }
        Err(problem.unwrap_or_else(|| ApiError::invalid("The archive has a list without images")))
    }

    fn document(&self, path: &str) -> Result<&str> {
        let path = clean(path);
        let text = self.documents.get(self.links.get(&path).unwrap_or(&path));
        text.map(String::as_str)
            .ok_or_else(|| ApiError::invalid(format!("The archive has no {path}")))
    }

    fn json(&self, path: &str) -> Result<Value> {
        let text = self.document(path)?;
        self.read.set(self.read.get() + text.len());
        if self.read.get() > MOST_READ {
            return Err(ApiError::invalid("The lists of images in the archive are too long"));
        }
        serde_json::from_str(text)
            .map_err(|error| ApiError::invalid(format!("{path} in the archive: {error}")))
    }

    fn layer(&self, path: &str) -> Result<Layer> {
        let path = clean(path);
        let layer = self.layers.get(self.links.get(&path).unwrap_or(&path));
        layer.cloned().ok_or_else(|| ApiError::invalid(format!("The archive has no {path}")))
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// What a list has, without BuildKit's notes about how it has built the images. They look like
/// images for a platform that is unknown.
fn images_in(list: &Value) -> impl Iterator<Item = &Value> {
    let entries = list["manifests"].as_array().into_iter().flatten();
    entries.filter(|entry| entry["platform"]["os"] != "unknown")
}

fn texts(list: &Value) -> Vec<String> {
    let texts = list.as_array().into_iter().flatten().filter_map(Value::as_str);
    texts.map(str::to_owned).collect()
}

/// containerd writes the complete name. The other annotation often only has the tag, which is not
/// enough.
fn name_in(annotations: &Value) -> Option<String> {
    let reference = annotations["org.opencontainers.image.ref.name"].as_str();
    let reference = reference.filter(|name| name.contains([':', '/']));
    annotations["io.containerd.image.name"].as_str().or(reference).map(str::to_owned)
}
