//! The stand-ins as JavaScript objects, with the interfaces of the real machine and the real image
//! store. So the engine for JavaScript can be tested, and used, before those are ready.

use js_sys::{Function, Promise, Reflect, Uint8Array};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{future_to_promise, spawn_local};
use wci_core::host::{
    ContainerSpec, ImageError, ImageStore, Process, Program, PullRequest, PushRequest, Runtime,
    RuntimeError,
};
use wci_js::{JsClock, bytes, error, from_js, to_js};
use wci_stand_ins::{Shelf, StandInImages, StandInProcess, StandInRuntime};

/// The images that are there from the start. Others have to be pulled.
const PRESENT: [&str; 2] =
    ["docker.io/library/alpine:3.20.5", "docker.io/cauldron/terminal:latest"];

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
import type { ImageStoreHost, RuntimeHost } from "../../../machine/src/types.ts";
"#;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "RuntimeHost")]
    pub type RuntimeHost;
    #[wasm_bindgen(typescript_type = "ImageStoreHost")]
    pub type ImageStoreHost;
}

thread_local! {
    /// The files of the images, which belong to both.
    static SHELF: Shelf = Shelf::default();
}

/// Runs containers without a kernel, and forgets everything when it ends.
#[wasm_bindgen(js_name = createMachine)]
pub fn create_machine() -> RuntimeHost {
    let machine = StandInMachine(Rc::new(StandInRuntime::new(
        JsClock,
        SHELF.with(Shelf::clone),
        spawn_local,
    )));
    JsValue::from(machine).unchecked_into()
}

/// Knows a few images, and pretends to download them.
#[wasm_bindgen(js_name = createImageStore)]
pub fn create_image_store() -> ImageStoreHost {
    let store =
        StandInStore(Rc::new(StandInImages::new(JsClock, SHELF.with(Shelf::clone), &PRESENT)));
    JsValue::from(store).unchecked_into()
}

fn runtime_error(problem: RuntimeError) -> JsValue {
    let kind = match problem {
        RuntimeError::ProgramNotFound(_) => "programNotFound",
        RuntimeError::CannotRun(_) => "cannotRun",
        RuntimeError::NotFound(_) => "notFound",
        RuntimeError::NotDirectory(_) => "notDirectory",
        RuntimeError::ReadOnly(_) => "readOnly",
        RuntimeError::Taken(_) => "taken",
        RuntimeError::PortInUse { .. } => "portInUse",
        RuntimeError::Checkpoint(ref refusal) => match refusal {
            wci_core::host::CheckpointRefusal::None => "none",
            wci_core::host::CheckpointRefusal::DiskNewer { .. } => "disk-newer",
            wci_core::host::CheckpointRefusal::Incompatible { .. } => "incompatible",
            wci_core::host::CheckpointRefusal::Damaged { .. } => "damaged",
        },
        // Nothing listens in these containers, so this object has no `connect` that could be refused,
        // and no `listen`.
        RuntimeError::Refused(_) | RuntimeError::Unsupported(_) | RuntimeError::Failed(_) => {
            "failed"
        }
    };
    error(kind, &problem.message())
}

fn image_error(problem: ImageError) -> JsValue {
    let kind = if matches!(problem, ImageError::NotFound(_)) { "notFound" } else { "failed" };
    error(kind, &problem.message())
}

fn read<T: DeserializeOwned>(value: &JsValue) -> Result<T, JsValue> {
    from_js(value).map_err(|problem| error("failed", &problem))
}

/// Starts a task whose result goes to JavaScript.
///
/// The methods below are not `async` themselves. A call would then borrow its object until it is
/// over, and JavaScript could not free the object in the meantime.
fn answer<T: Serialize>(task: impl Future<Output = Result<T, JsValue>> + 'static) -> Promise {
    future_to_promise(async move { task.await.map(|result| to_js(&result)) })
}

#[wasm_bindgen(skip_typescript)]
pub struct StandInMachine(Rc<StandInRuntime<JsClock>>);

impl StandInMachine {
    fn answer<T: Serialize>(
        &self,
        task: impl AsyncFnOnce(&StandInRuntime<JsClock>) -> Result<T, RuntimeError> + 'static,
    ) -> Promise {
        let machine = self.0.clone();
        answer(async move { task(&machine).await.map_err(runtime_error) })
    }
}

#[wasm_bindgen]
impl StandInMachine {
    pub fn info(&self) -> Promise {
        self.answer(async |machine| machine.info().await)
    }

    pub fn create(&self, container: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            let container: ContainerSpec = read(&container)?;
            machine.create(&container).await.map_err(runtime_error)
        })
    }

    pub fn start(&self, container: JsValue) -> Promise {
        let machine = self.0.clone();
        future_to_promise(async move {
            let container: ContainerSpec = read(&container)?;
            let process = machine.start(&container).await.map_err(runtime_error)?;
            Ok(StandInProgram(Rc::new(process)).into())
        })
    }

    pub fn exec(&self, container: String, program: JsValue) -> Promise {
        let machine = self.0.clone();
        future_to_promise(async move {
            let program: Program = read(&program)?;
            let process = machine.exec(&container, &program).await.map_err(runtime_error)?;
            Ok(StandInProgram(Rc::new(process)).into())
        })
    }

    pub fn remove(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.remove(&container).await)
    }

    #[wasm_bindgen(js_name = removeVolume)]
    pub fn remove_volume(&self, volume: String) -> Promise {
        self.answer(async move |machine| machine.remove_volume(&volume).await)
    }

    #[wasm_bindgen(js_name = copyFiles)]
    pub fn copy_files(&self, from: JsValue, to: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            machine.copy_files(&read(&from)?, &read(&to)?).await.map_err(runtime_error)
        })
    }

    pub fn mount(&self, container: String, mount: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(
            async move { machine.mount(&container, &read(&mount)?).await.map_err(runtime_error) },
        )
    }

    pub fn unmount(&self, container: String, target: String) -> Promise {
        self.answer(async move |machine| machine.unmount(&container, &target).await)
    }

    pub fn pause(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.pause(&container).await)
    }

    pub fn unpause(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.unpause(&container).await)
    }

    pub fn update(&self, container: String, limits: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(
            async move { machine.update(&container, &read(&limits)?).await.map_err(runtime_error) },
        )
    }

    #[wasm_bindgen(js_name = joinNetwork)]
    pub fn join_network(&self, container: String, connection: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            machine.join_network(&container, &read(&connection)?).await.map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = leaveNetwork)]
    pub fn leave_network(&self, container: String, network: String) -> Promise {
        self.answer(async move |machine| machine.leave_network(&container, &network).await)
    }

    pub fn usage(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.usage(&container).await)
    }

    pub fn processes(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.processes(&container).await)
    }

    pub fn live(&self, after: Option<f64>) -> Promise {
        self.answer(async move |machine| machine.live(after.map(|it| it as u64)).await)
    }

    pub fn stat(&self, place: JsValue, path: String) -> Promise {
        let machine = self.0.clone();
        answer(async move { machine.stat(&read(&place)?, &path).await.map_err(runtime_error) })
    }

    #[wasm_bindgen(js_name = listFiles)]
    pub fn list_files(&self, place: JsValue, path: String) -> Promise {
        let machine = self.0.clone();
        answer(
            async move { machine.list_files(&read(&place)?, &path).await.map_err(runtime_error) },
        )
    }

    #[wasm_bindgen(js_name = readFiles)]
    pub fn read_files(&self, place: JsValue, path: String, name: String) -> Promise {
        let machine = self.0.clone();
        future_to_promise(async move {
            let archive = machine.read_files(&read(&place)?, &path, &name).await;
            archive.map(bytes::to_js).map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = followFiles)]
    pub fn follow_files(&self, place: JsValue, options: JsValue) -> Promise {
        let machine = self.0.clone();
        future_to_promise(async move {
            let files = !options.is_undefined()
                && !options.is_null()
                && read::<Value>(&options)?["files"] == true;
            machine
                .follow_files(&read(&place)?, files)
                .await
                .map(bytes::to_js)
                .map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = writeFiles)]
    pub fn write_files(
        &self,
        place: JsValue,
        path: String,
        archive: JsValue,
        options: JsValue,
    ) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            let options: Value = read(&options)?;
            let archive = bytes::from_js(archive);
            let (keeps_kind, rollback) = (options["keepKind"] == true, options["rollback"] == true);
            let place = read(&place)?;
            machine
                .write_files(&place, &path, archive, keeps_kind, rollback)
                .await
                .map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = writeFile)]
    pub fn write_file(
        &self,
        place: JsValue,
        path: String,
        data: JsValue,
        owner: JsValue,
    ) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            let (place, data, owner) = (read(&place)?, bytes::from_js(data), read(&owner)?);
            machine.write_file(&place, &path, data, owner).await.map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = editFiles)]
    pub fn edit_files(&self, place: JsValue, path: String, edit: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            machine.edit_files(&read(&place)?, &path, read(&edit)?).await.map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = compareFiles)]
    pub fn compare_files(
        &self,
        place: JsValue,
        path: String,
        target: JsValue,
        to: String,
        moving: bool,
    ) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            machine
                .compare_files(&read(&place)?, &path, &read(&target)?, &to, moving)
                .await
                .map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = moveFile)]
    pub fn move_file(&self, place: JsValue, path: String, to: String, how: JsValue) -> Promise {
        let machine = self.0.clone();
        answer(async move {
            let how =
                if how.is_undefined() { wci_core::host::MoveFile::Replace } else { read(&how)? };
            machine.move_file(&read(&place)?, &path, &to, how).await.map_err(runtime_error)
        })
    }

    #[wasm_bindgen(js_name = removeFiles)]
    pub fn remove_files(&self, place: JsValue, path: String) -> Promise {
        let machine = self.0.clone();
        answer(
            async move { machine.remove_files(&read(&place)?, &path).await.map_err(runtime_error) },
        )
    }

    pub fn changes(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.changes(&container).await)
    }

    #[wasm_bindgen(js_name = readLayer)]
    pub fn read_layer(&self, container: String) -> Promise {
        let machine = self.0.clone();
        future_to_promise(async move {
            machine.read_layer(&container).await.map(bytes::to_js).map_err(runtime_error)
        })
    }

    pub fn size(&self, container: String) -> Promise {
        self.answer(async move |machine| machine.size(&container).await)
    }

    #[wasm_bindgen(js_name = volumeSize)]
    pub fn volume_size(&self, volume: String) -> Promise {
        self.answer(async move |machine| machine.volume_size(&volume).await)
    }
}

#[wasm_bindgen(skip_typescript)]
pub struct StandInProgram(Rc<StandInProcess<JsClock>>);

#[wasm_bindgen]
impl StandInProgram {
    #[wasm_bindgen(getter)]
    pub fn pid(&self) -> u32 {
        self.0.pid()
    }

    pub fn output(&self) -> Promise {
        let process = self.0.clone();
        future_to_promise(async move {
            let Some(piece) = process.output().await else { return Ok(JsValue::NULL) };
            let result: JsValue = js_sys::Object::new().into();
            Reflect::set(&result, &"stream".into(), &to_js(&piece.stream))?;
            Reflect::set(&result, &"data".into(), &Uint8Array::from(&piece.data[..]))?;
            // Without it, the engine takes each piece for a repetition of the first one.
            Reflect::set(&result, &"at".into(), &JsValue::from_f64(piece.at as f64))?;
            Ok(result)
        })
    }

    pub fn input(&self, data: Vec<u8>) -> Promise {
        let process = self.0.clone();
        answer(async move {
            process.input(data).await;
            Ok(())
        })
    }

    #[wasm_bindgen(js_name = endInput)]
    pub fn end_input(&self) -> Promise {
        let process = self.0.clone();
        answer(async move {
            process.end_input().await;
            Ok(())
        })
    }

    pub fn signal(&self, signal: u8) -> Promise {
        let process = self.0.clone();
        answer(async move {
            process.signal(signal).await;
            Ok(())
        })
    }

    pub fn resize(&self, size: JsValue) -> Promise {
        let process = self.0.clone();
        answer(async move {
            process.resize(read(&size)?).await;
            Ok(())
        })
    }

    pub fn exit(&self) -> Promise {
        let process = self.0.clone();
        answer(async move { Ok(process.exit().await) })
    }

    /// Nobody needs it any more. See `core/web/remote.ts`.
    pub fn release(self) {}
}

#[wasm_bindgen(skip_typescript)]
pub struct StandInStore(Rc<StandInImages<JsClock>>);

#[wasm_bindgen]
impl StandInStore {
    pub fn list(&self) -> Promise {
        let store = self.0.clone();
        answer(async move { store.list().await.map_err(image_error) })
    }

    /// It is over so soon that nobody has to be able to stop it.
    pub fn pull(&self, request: JsValue, progress: Function) -> Promise {
        let store = self.0.clone();
        answer(async move {
            let request: PullRequest = read(&request)?;
            let report = |step| drop(progress.call1(&JsValue::NULL, &to_js(&step)));
            store.pull(&request, &report).await.map_err(image_error)
        })
    }

    pub fn push(&self, request: JsValue, progress: Function) -> Promise {
        let store = self.0.clone();
        answer(async move {
            let request: PushRequest = read(&request)?;
            let report = |step| drop(progress.call1(&JsValue::NULL, &to_js(&step)));
            store.push(&request, &report).await.map_err(image_error)
        })
    }

    pub fn untag(&self, name: String) -> Promise {
        let store = self.0.clone();
        answer(async move { store.untag(&name).await.map_err(image_error) })
    }

    pub fn remove(&self, id: String) -> Promise {
        let store = self.0.clone();
        answer(async move { store.remove(&id).await.map_err(image_error) })
    }

    pub fn tag(&self, id: String, name: String) -> Promise {
        let store = self.0.clone();
        answer(async move { store.tag(&id, &name).await.map_err(image_error) })
    }

    #[wasm_bindgen(js_name = readLayer)]
    pub fn read_layer(&self, digest: String) -> Promise {
        let store = self.0.clone();
        future_to_promise(async move {
            store.read_layer(&digest).await.map(bytes::to_js).map_err(image_error)
        })
    }

    #[wasm_bindgen(js_name = addLayer)]
    pub fn add_layer(&self, archive: JsValue) -> Promise {
        let store = self.0.clone();
        answer(async move { store.add_layer(bytes::from_js(archive)).await.map_err(image_error) })
    }

    #[wasm_bindgen(js_name = addImage)]
    pub fn add_image(&self, config: String) -> Promise {
        let store = self.0.clone();
        answer(async move { store.add_image(&config).await.map_err(image_error) })
    }
}
