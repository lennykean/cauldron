//! Containers and volumes in a browser, for tests. In the finished product, the kernel and the disk
//! worker use the crates directly.

mod host;
mod shared;

use host::{HostStorage, Opened};
use js_sys::{Atomics, Int32Array, SharedArrayBuffer};
use shared::JsSharedMemory;
use wasm_bindgen::prelude::*;
use wci_files::file_system::{Changes, Event, FileSystem, New, Owner, Position};
use wci_files::volume::{MEMORY, VolumeClient, VolumeServer, deliver, worker_has_stopped};
use wci_files::{Options, ROOT};
use wci_images::{Memory, open_volume};
use wci_testing::{bench, kill};

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
/**
 * Named stores, for example files in the browser's private file system.
 *
 * An open store is a number. That way, the kernel's threads can share it, and each worker can have
 * its own table of open files behind the numbers.
 */
export interface Storage {
  /**
   * Any number of workers can open the same store with "read". It fails with a "NotFoundError" if
   * the store is missing. "write" creates the store, and keeps everybody else out.
   */
  open(name: string, access: "read" | "write"): Promise<number>;
  close(store: number): void;
  /** Fills the buffer, and returns how many bytes there were. */
  read(store: number, position: number, buffer: Uint8Array): number;
  write(store: number, position: number, data: Uint8Array): void;
  size(store: number): number;
  resize(store: number, size: number): void;
  /** Returns when everything written so far is safe. */
  flush(store: number): void;
}
"#;

/// Size in bytes required for a volume's `SharedArrayBuffer`.
#[wasm_bindgen(js_name = volumeMemoryBytes)]
pub fn volume_memory_bytes() -> u32 {
    MEMORY
}

/// Marks a volume worker as stopped in shared memory so waiting clients fail instead of hanging.
#[wasm_bindgen(js_name = markVolumeStopped)]
pub fn mark_volume_stopped(buffer: SharedArrayBuffer) -> Result<(), JsError> {
    let memory = JsSharedMemory::new(buffer)?;
    worker_has_stopped(&memory);
    Ok(())
}

/// The owning worker side of a shared volume. Sleeps in `Atomics.wait` between requests.
#[wasm_bindgen]
pub struct VolumeWorker {
    server: VolumeServer<Opened, std::sync::Mutex<wci_files::State<Opened>>, JsSharedMemory>,
}

#[wasm_bindgen]
impl VolumeWorker {
    pub async fn open(
        name: &str,
        storage: HostStorage,
        buffer: SharedArrayBuffer,
    ) -> Result<VolumeWorker, JsError> {
        let memory = JsSharedMemory::new(buffer)?;
        let events = memory.clone();
        let options = Options {
            write_later: true,
            listener: Some(Box::new(move |event: Event| deliver(&events, &event))),
            ..Options::default()
        };
        let files = open_volume(&storage, name, options).await?;
        Ok(VolumeWorker { server: VolumeServer::new(files, memory) })
    }

    /// Serves requests synchronously using `Atomics.wait` until a client calls `stopWorker`.
    /// Checks consistency on shutdown and returns a JSON summary.
    pub fn run(&self) -> Result<String, JsError> {
        self.server.run().map_err(errno)?;
        let summary = self.server.files().check().map_err(|d| JsError::new(&format!("{d:?}")))?;
        Ok(format!(
            r#"{{"files":{},"nameless":{},"changed":{},"blocks":{}}}"#,
            summary.files, summary.nameless, summary.changed, summary.blocks
        ))
    }
}

/// Client handle to a shared volume from any worker.
#[wasm_bindgen]
pub struct VolumeHandle {
    client: VolumeClient<JsSharedMemory>,
}

#[wasm_bindgen]
impl VolumeHandle {
    pub fn connect(buffer: SharedArrayBuffer) -> Result<VolumeHandle, JsError> {
        let memory = JsSharedMemory::new(buffer)?;
        let client = VolumeClient::connect(memory).map_err(errno)?;
        Ok(VolumeHandle { client })
    }

    pub fn number(&self) -> u32 {
        self.client.number()
    }

    pub fn root(&self) -> f64 {
        self.client.root() as f64
    }

    pub fn create(
        &self,
        directory: f64,
        name: &str,
        is_directory: bool,
        now: f64,
    ) -> Result<f64, JsError> {
        let new = if is_directory { New::Directory } else { New::File };
        let owner =
            Owner { permissions: if is_directory { 0o755 } else { 0o644 }, owner: 0, group: 0 };
        let node = self
            .client
            .create(directory as u64, name.as_bytes(), new, owner, now as i64)
            .map_err(errno)?;
        Ok(node as f64)
    }

    pub fn lookup(&self, directory: f64, name: &str) -> Result<f64, JsError> {
        let (node, _) = self.client.lookup(directory as u64, name.as_bytes()).map_err(errno)?;
        Ok(node as f64)
    }

    pub fn write(
        &self,
        node: f64,
        position: f64,
        data: &[u8],
        append: bool,
        now: f64,
    ) -> Result<f64, JsError> {
        let pos = if append { Position::End } else { Position::At(position as u64) };
        let mut slice = data;
        let written = self.client.write(node as u64, pos, &mut slice, now as i64);
        Ok(written.map_err(errno)?.end as f64)
    }

    pub fn read(&self, node: f64, position: f64, max_len: usize) -> Result<Vec<u8>, JsError> {
        let mut buf = vec![0u8; max_len];
        let mut rest = &mut buf[..];
        self.client.read(node as u64, position as u64, &mut rest).map_err(errno)?;
        let len = max_len - rest.len();
        buf.truncate(len);
        Ok(buf)
    }

    pub fn chmod(&self, node: f64, permissions: u32, now: f64) -> Result<(), JsError> {
        let changes = Changes {
            permissions: Some(permissions),
            changed: Some(now as i64),
            ..Changes::default()
        };
        self.client.set_attributes(node as u64, &changes).map_err(errno)
    }

    pub fn rename(
        &self,
        from_dir: f64,
        from: &str,
        to_dir: f64,
        to: &str,
        now: f64,
    ) -> Result<(), JsError> {
        self.client
            .rename(from_dir as u64, from.as_bytes(), to_dir as u64, to.as_bytes(), now as i64)
            .map_err(errno)
    }

    pub fn remove(
        &self,
        dir: f64,
        name: &str,
        is_directory: bool,
        now: f64,
    ) -> Result<(), JsError> {
        self.client.remove(dir as u64, name.as_bytes(), is_directory, now as i64).map_err(errno)
    }

    pub fn release(&self, node: f64) {
        self.client.release(node as u64);
    }

    pub fn sync(&self) -> Result<(), JsError> {
        self.client.sync(ROOT).map_err(errno)
    }

    pub fn watch(&self, node: f64, watch: u32) -> Result<(), JsError> {
        self.client.watch(node as u64, watch).map_err(errno)
    }

    #[wasm_bindgen(js_name = stopWatching)]
    pub fn stop_watching(&self, node: f64, watch: u32) {
        self.client.stop_watching(node as u64, watch);
    }

    /// Returns the next watch event as JSON, or `undefined` if none is queued.
    #[wasm_bindgen(js_name = nextEvent)]
    pub fn next_event(&self) -> Option<String> {
        let incoming = self.client.next_event()?;
        let event = incoming.event();
        let name = String::from_utf8_lossy(event.name);
        Some(
            serde_json::json!({
                "watch": event.watch,
                "what": format!("{:?}", event.what),
                "name": name,
                "cookie": event.cookie,
                "isDirectory": event.is_directory,
            })
            .to_string(),
        )
    }

    #[wasm_bindgen(js_name = waitForEvent)]
    pub fn wait_for_event(&self, timeout_ms: Option<u32>) {
        self.client.wait_for_event(timeout_ms);
    }

    pub fn disconnect(&self) -> Result<(), JsError> {
        self.client.disconnect(self.client.number()).map_err(errno)
    }

    #[wasm_bindgen(js_name = stopWorker)]
    pub fn stop_worker(&self) -> Result<(), JsError> {
        self.client.stop_worker().map_err(errno)
    }

    #[wasm_bindgen(js_name = benchAttributes)]
    pub fn bench_attributes(&self, count: u32) -> Result<(), JsError> {
        bench::bench_attributes(&self.client, count).map_err(errno)
    }

    #[wasm_bindgen(js_name = benchRead)]
    pub fn bench_read(&self, node: f64, count: u32, size: usize) -> Result<(), JsError> {
        bench::bench_read(&self.client, node as u64, count, size).map_err(errno)
    }
}

/// Writes `count` small files into a fresh volume in OPFS, syncs, then reads and verifies them
/// both warm and after reopening. Returns timings as JSON.
#[wasm_bindgen(js_name = benchSmallFiles)]
pub async fn bench_small_files(
    storage: HostStorage,
    name: &str,
    count: u32,
) -> Result<String, JsError> {
    let now = || {
        js_sys::Reflect::get(&js_sys::global(), &"performance".into())
            .and_then(|p| js_sys::Reflect::get(&p, &"now".into()))
            .and_then(|f| {
                js_sys::Function::from(f)
                    .call0(&js_sys::Reflect::get(&js_sys::global(), &"performance".into()).unwrap())
            })
            .ok()
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0)
    };

    let files =
        open_volume(&storage, name, Options { write_later: true, ..Options::default() }).await?;
    let t0 = now();
    let written_bytes = bench::write_small_files(&files, count).map_err(errno)?;
    let t1 = now();
    files.sync_all().map_err(errno)?;
    let t2 = now();
    let read_bytes = bench::read_small_files(&files, count).map_err(errno)?;
    let t3 = now();
    files.check().map_err(|d| JsError::new(&format!("{d:?}")))?;
    drop(files);

    let t4 = now();
    let reopened = open_volume(&storage, name, Options::default()).await?;
    let reopen_bytes = bench::read_small_files(&reopened, count).map_err(errno)?;
    let t5 = now();
    reopened.check().map_err(|d| JsError::new(&format!("{d:?}")))?;
    drop(reopened);

    assert_eq!(written_bytes, read_bytes);
    assert_eq!(written_bytes, reopen_bytes);

    Ok(serde_json::json!({
        "files": count,
        "bytes": written_bytes,
        "createMs": t1 - t0,
        "syncMs": t2 - t1,
        "writeTotalMs": t2 - t0,
        "readMs": t3 - t2,
        "reopenAndReadMs": t5 - t4,
    })
    .to_string())
}

/// Runs deterministic random operations on a volume in OPFS until `maxOps` or terminated.
/// Stores the latest committed operation count into `progress[0]` (a `SharedArrayBuffer` Int32Array)
/// so the parent knows the exact committed count after `worker.terminate()`.
#[wasm_bindgen(js_name = crashWrite)]
pub async fn crash_write(
    storage: HostStorage,
    name: &str,
    seed: u32,
    max_ops: u32,
    progress: SharedArrayBuffer,
) -> Result<u32, JsError> {
    let words = Int32Array::new(&progress);
    let files = open_volume(&storage, name, kill::options(false)).await?;
    let last = std::cell::Cell::new(0u32);
    kill::write(
        &files,
        seed as u64,
        &mut |done| {
            last.set(done as u32);
            let _ = Atomics::store(&words, 0, done as i32);
        },
        &mut || last.get() >= max_ops,
    )
    .map_err(|e| JsError::new(&e))?;
    Ok(last.get())
}

/// Verifies a volume in OPFS after the writer was killed at a random moment.
/// Compares against `before` (which is copied from before the writer started; if `fromEmpty` is
/// true, compares against an empty volume). Returns the verified operation number.
#[wasm_bindgen(js_name = crashCheck)]
pub async fn crash_check(
    before_storage: Option<HostStorage>,
    before_name: Option<String>,
    found_storage: HostStorage,
    found_name: &str,
    seed: u32,
    done: u32,
) -> Result<u32, JsError> {
    let found = open_volume(&found_storage, found_name, kill::options(false)).await?;
    let verified = match (before_storage, before_name) {
        (Some(bs), Some(bn)) => {
            let before = open_volume(&bs, &bn, kill::options(false)).await?;
            kill::check(&before, &found, seed as u64, done as u64)
        }
        _ => {
            let empty = Memory::default();
            let before = open_volume(&empty, "empty", kill::options(false)).await?;
            // Memory-backed `before` has a different `S` than `Opened`; compare via State::copy.
            check_from_empty(&before, &found, seed as u64, done as u64)
        }
    };
    verified.map(|n| n as u32).map_err(|e| JsError::new(&e))
}

fn check_from_empty<S1, L1, S2, L2>(
    before: &wci_files::StoredFiles<S1, L1>,
    found: &wci_files::StoredFiles<S2, L2>,
    seed: u64,
    done: u64,
) -> Result<u64, String>
where
    S1: wci_files::Store + Send + Sync,
    L1: wci_files::Lock<wci_files::State<S1>> + Sync,
    S2: wci_files::Store + Send + Sync,
    L2: wci_files::Lock<wci_files::State<S2>> + Sync,
{
    use wci_testing::kill::explain;
    use wci_testing::model::State;
    use wci_testing::random::{Random, operation, perform};

    const FURTHER: u64 = 200_000;
    found.check().map_err(|why| format!("{why:?}"))?;
    let files = State::copy(found);
    let (model, latest) = kill::start(before);
    let mut random = Random::new(seed);
    let mut why = String::new();
    let mut last = model.0.lock().unwrap().clone();
    for number in 0..=done + FURTHER {
        let time = latest + number as i64 + 1;
        let op = operation(&last, &mut random, time);
        perform(&model, &op, time);
        let next = model.0.lock().unwrap().clone();
        if number >= done {
            match explain(&files, &[&last, &next], &|_, _| false) {
                Ok(()) => return Ok(number),
                Err(problem) if number <= done + 1 => why += &format!("{number}: {problem}\n"),
                Err(_) => {}
            }
        }
        last = next;
    }
    Err(format!("this is none of the states that the files were in after operation {done}:\n{why}"))
}

fn errno(error: wci_files::file_system::Error) -> JsError {
    JsError::new(&format!("{error:?}"))
}
