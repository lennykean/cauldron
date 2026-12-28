//! The engine for JavaScript, in browsers and in Node.
//!
//! The engine has to run in a worker, because the browser's private file system only offers
//! synchronous access there. Whoever starts it passes in the machine, the image store and the
//! storage. Their types are in [`TYPES`]. Everything else here exists everywhere: timers, the time
//! and random numbers.

mod images;
mod part;
mod runtime;
mod storage;
mod vault;

use futures::future::LocalBoxFuture;
use images::JsImages;
use js_sys::Uint8Array;
use part::JsPart;
use runtime::JsRuntime;
use std::rc::Rc;
use storage::{BrowserStorage, JsStorage};
use vault::JsVault;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;
use wci_compose::api::Projects;
use wci_core::host::Host;
use wci_core::{Connection, Engine, KeptEditorBackups, Message, Settings, StartMode};
use wci_environments::Environments;
use wci_js::JsClock;
use wci_runs::Runs;

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
import type { ImageStoreHost, RuntimeHost } from "../../../machine/src/types.ts";
import type { VaultHost } from "../../web/vault.ts";

/**
 * Named stores, for example files in the browser's private file system. This is the same interface
 * as in the images track, so one implementation is enough for both.
 *
 * An open store is a number.
 */
export interface Storage {
  /** "write" creates the store if needed, and keeps everybody else out. */
  open(name: string, access: "read" | "write"): Promise<number>;
  close(store: number): void;
  /** Fills the buffer, and returns how many bytes there were. */
  read(store: number, position: number, buffer: Uint8Array): number;
  write(store: number, position: number, data: Uint8Array): void;
  size(store: number): number;
  resize(store: number, size: number): void;
  /** Returns when everything written so far is safe. */
  flush(store: number): void;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
  /** How large all stores are together, also those that are open. */
  used(): Promise<number>;
}

/** Carries the engine's messages to one client. */
export interface Outlet {
  /** Any message except `data`, as JSON. */
  send(message: string): void;
  sendData(id: number, data: Uint8Array): void;
}

/** Answers the requests below `/cauldron/v1/NAME`. The path still has everything, as in `/cauldron/v1/network?stream=1`. */
export interface Part {
  request(method: string, path: string, body: string): Promise<PartAnswer>;
}
export interface PartAnswer {
  status: number;
  /** JSON. */
  body: ReadableStream<Uint8Array> | null;
}
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "RuntimeHost")]
    pub type RuntimeHost;
    #[wasm_bindgen(typescript_type = "ImageStoreHost")]
    pub type ImageStoreHost;

    #[wasm_bindgen(typescript_type = "VaultHost")]
    pub type VaultHost;

    #[wasm_bindgen(typescript_type = "Part")]
    pub type Part;

    #[wasm_bindgen(typescript_type = "Outlet")]
    pub type Outlet;
    #[wasm_bindgen(method)]
    fn send(this: &Outlet, message: &str);
    #[wasm_bindgen(method, js_name = sendData)]
    fn send_data(this: &Outlet, id: u32, data: Uint8Array);

    #[wasm_bindgen(js_namespace = console)]
    fn warn(message: &str);
    #[wasm_bindgen(js_namespace = crypto, js_name = getRandomValues)]
    fn get_random_values(buffer: &mut [u8]);
}

struct Browser {
    runtime: JsRuntime,
    images: JsImages,
    storage: BrowserStorage,
    vault: JsVault,
}

impl Host for Browser {
    type Runtime = JsRuntime;
    type Images = JsImages;
    type Storage = BrowserStorage;
    type Clock = JsClock;
    type Vault = JsVault;

    fn runtime(&self) -> &Self::Runtime {
        &self.runtime
    }

    fn images(&self) -> &Self::Images {
        &self.images
    }

    fn storage(&self) -> &Self::Storage {
        &self.storage
    }

    fn clock(&self) -> &Self::Clock {
        &JsClock
    }

    fn vault(&self) -> &Self::Vault {
        &self.vault
    }

    fn spawn(&self, task: LocalBoxFuture<'static, ()>) {
        spawn_local(task);
    }

    fn random(&self, buffer: &mut [u8]) {
        get_random_values(buffer);
    }

    fn warn(&self, message: &str) {
        warn(message);
    }
}

#[wasm_bindgen]
pub struct WebEngine(Engine<Browser>);

#[wasm_bindgen]
pub struct OpenResult {
    engine: Option<WebEngine>,
    outcome_json: String,
}

#[wasm_bindgen]
impl OpenResult {
    #[wasm_bindgen(js_name = takeEngine)]
    pub fn take_engine(&mut self) -> Option<WebEngine> {
        self.engine.take()
    }

    #[wasm_bindgen(js_name = outcomeJson)]
    pub fn outcome_json(&self) -> String {
        self.outcome_json.clone()
    }
}

#[wasm_bindgen]
impl WebEngine {
    /// Restores everything from the storage, and starts the containers that should run.
    #[expect(clippy::too_many_arguments)]
    pub async fn open(
        storage: JsStorage,
        runtime: RuntimeHost,
        images: ImageStoreHost,
        vault: VaultHost,
        network: Part,
        was_closed: bool,
        aborted_openings: Option<String>,
        opening_id: Option<String>,
    ) -> Result<WebEngine, JsError> {
        let mut result = Self::open_with_mode(
            storage,
            runtime,
            images,
            vault,
            network,
            was_closed,
            aborted_openings,
            opening_id,
            "fresh".into(),
            None,
        )
        .await?;
        result.take_engine().ok_or_else(|| JsError::new("The engine did not start"))
    }

    /// Opens an engine in `"fresh"` or `"resume"` mode, returning both the optional live engine
    /// and the typed JSON `OpenOutcome`. Refused restores return `engine = None` with zero
    /// containers started.
    #[expect(clippy::too_many_arguments)]
    #[wasm_bindgen(js_name = openWithMode)]
    pub async fn open_with_mode(
        storage: JsStorage,
        runtime: RuntimeHost,
        images: ImageStoreHost,
        vault: VaultHost,
        network: Part,
        was_closed: bool,
        aborted_openings: Option<String>,
        opening_id: Option<String>,
        start_mode: String,
        expected_generation: Option<f64>,
    ) -> Result<OpenResult, JsError> {
        // Without this, a bug only says "unreachable", and nobody can find it.
        std::panic::set_hook(Box::new(|panic| warn(&format!("The engine broke: {panic}"))));
        let host = Browser {
            runtime: JsRuntime(runtime.into()),
            images: JsImages(images.into()),
            storage: BrowserStorage(storage),
            vault: JsVault(vault.into()),
        };
        let aborted_openings = aborted_openings
            .map(|text| text.split(',').filter(|id| !id.is_empty()).map(str::to_owned).collect())
            .unwrap_or_default();
        let settings = Settings { was_closed, aborted_openings, opening_id, ..Settings::default() };
        let mode = match start_mode.as_str() {
            "resume" => StartMode::Resume {
                expected_generation: expected_generation.map(|value| value as u64),
            },
            _ => StartMode::Fresh,
        };
        let (engine, outcome) = Engine::open_with_mode(host, settings, mode)
            .await
            .map_err(|problem| JsError::new(&problem))?;
        let engine = engine.map(|engine| {
            engine.extend("projects", Rc::new(Projects::default()));
            engine.extend("environments", Rc::new(Environments::default()));
            engine.extend("runs", Rc::new(Runs::default()));
            engine.extend("network", Rc::new(JsPart(network.into())));
            WebEngine(engine)
        });
        let outcome_json = serde_json::to_string(&outcome)
            .map_err(|error| JsError::new(&format!("Could not serialize open outcome: {error}")))?;
        Ok(OpenResult { engine, outcome_json })
    }

    /// Manual Suspend via the private worker control channel. Accepts an optional JSON-encoded
    /// multi-view editor backup manifest bound to the same checkpoint generation and returns JSON
    /// `SavedCheckpoint`.
    pub async fn suspend(&self, editor_backups_json: Option<String>) -> Result<String, JsError> {
        let editor_backups = match editor_backups_json {
            Some(raw) => {
                Some(serde_json::from_str::<KeptEditorBackups>(&raw).map_err(|error| {
                    JsError::new(&format!("Invalid editor backups manifest: {error}"))
                })?)
            }
            None => None,
        };
        let saved = self
            .0
            .suspend_with_backups(editor_backups)
            .await
            .map_err(|error| JsError::new(&error))?;
        serde_json::to_string(&saved)
            .map_err(|error| JsError::new(&format!("Could not serialize checkpoint: {error}")))
    }

    /// Optional periodic checkpoint via the private worker control channel. Accepts an optional
    /// JSON-encoded multi-view editor backup manifest bound to the same checkpoint generation and
    /// returns JSON `SavedCheckpoint` or `None` when skipped/idle.
    pub async fn checkpoint(
        &self,
        editor_backups_json: Option<String>,
    ) -> Result<Option<String>, JsError> {
        let editor_backups = match editor_backups_json {
            Some(raw) => {
                Some(serde_json::from_str::<KeptEditorBackups>(&raw).map_err(|error| {
                    JsError::new(&format!("Invalid editor backups manifest: {error}"))
                })?)
            }
            None => None,
        };
        let saved = self
            .0
            .checkpoint_with_backups(editor_backups)
            .await
            .map_err(|error| JsError::new(&error))?;
        saved
            .map(|it| {
                serde_json::to_string(&it).map_err(|error| {
                    JsError::new(&format!("Could not serialize checkpoint: {error}"))
                })
            })
            .transpose()
    }

    #[wasm_bindgen(js_name = isSuspended)]
    pub fn is_suspended(&self) -> bool {
        self.0.is_suspended()
    }

    /// Connects a client. When it leaves, free the result. With `can_answer`, there is a person who
    /// says which project may use their logins, so only the page itself can have this.
    pub fn connect(&self, outlet: Outlet, can_answer: bool) -> Client {
        let engine = if can_answer { self.0.for_page() } else { self.0.clone() };
        Client(engine.connect(move |message| match message.into_json() {
            Ok(text) => outlet.send(&text),
            Err((id, data)) => outlet.send_data(id, Uint8Array::from(&data[..])),
        }))
    }
}

#[wasm_bindgen]
pub struct Client(Connection<Browser>);

#[wasm_bindgen]
impl Client {
    /// Takes any message from the client except `data`, as JSON. After an error, the connection
    /// should be closed.
    pub fn receive(&self, message: &str) -> Result<(), JsError> {
        Ok(self.0.receive(Message::from_json(message)?)?)
    }

    #[wasm_bindgen(js_name = receiveData)]
    pub fn receive_data(&self, id: u32, data: Vec<u8>) -> Result<(), JsError> {
        Ok(self.0.receive(Message::Data { id, data })?)
    }
}
