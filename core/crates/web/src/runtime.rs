//! The machine, as an object from JavaScript.

use futures::stream::{self, StreamExt};
use js_sys::{Reflect, Uint8Array};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use std::collections::BTreeMap;
use wasm_bindgen::prelude::*;
use wci_core::host::{
    BeginCheckpoint, Bytes, CheckpointRefusal, Client, Connection, ContainerSpec, Exit, FileChange,
    FileEdit, FileInfo, FileRelation, FolderEntry, Limits, Listening, LivePicture, MachineInfo,
    MachineLimits, MachineSpace, Mount, MoveFile, NetworkConnection, Output, Owner, Place,
    PreparedCheckpoint, Process, ProcessInfo, Program, Rescued, RestoredCheckpoint, RestoredRun,
    Runtime, RuntimeError, SavedCheckpoint, ServerPlace, Stored, Stream, TerminalSize, To, Usage,
    WebFile,
};
use wci_js::{Cancel, bytes};

/// The exit code of a program whose machine is gone. Docker has the same one for programs that it
/// has lost.
const LOST: i32 = 255;

pub struct JsRuntime(pub JsValue);

pub struct JsProcess {
    handle: JsValue,
    pid: u32,
    run: u32,
}

fn failed(error: &JsValue) -> RuntimeError {
    let message = wci_js::message(error);
    let kind = wci_js::text(error, "kind").or_else(|| wci_js::text(error, "status"));
    match kind.as_deref() {
        Some("programNotFound") => RuntimeError::ProgramNotFound(message),
        Some("cannotRun") => RuntimeError::CannotRun(message),
        Some("notFound") => RuntimeError::NotFound(message),
        Some("notDirectory") => RuntimeError::NotDirectory(message),
        Some("readOnly") => RuntimeError::ReadOnly(message),
        Some("taken") => RuntimeError::Taken(message),
        Some("none") => RuntimeError::Checkpoint(CheckpointRefusal::None),
        Some("disk-newer") => RuntimeError::Checkpoint(CheckpointRefusal::DiskNewer {
            generation: wci_js::number(error, "generation").unwrap_or_default() as u64,
            saved_at: wci_js::number(error, "savedAt").unwrap_or_default() as u64,
            reason: message,
        }),
        Some("incompatible") => RuntimeError::Checkpoint(CheckpointRefusal::Incompatible {
            generation: wci_js::number(error, "generation").unwrap_or_default() as u64,
            reason: message,
        }),
        Some("damaged") => RuntimeError::Checkpoint(CheckpointRefusal::Damaged { reason: message }),
        _ if wci_js::text(error, "code").as_deref() == Some("ECONNREFUSED") => {
            RuntimeError::Refused(message)
        }
        Some("portInUse") => {
            let port = wci_js::number(error, "port").unwrap_or_default() as u16;
            RuntimeError::PortInUse { port, message }
        }
        _ if wci_js::text(error, "code").as_deref() == Some("EADDRINUSE") => {
            RuntimeError::Taken(message)
        }
        _ => RuntimeError::Failed(message),
    }
}

fn connection(streams: JsValue) -> Result<Connection, RuntimeError> {
    let field = |name: &str| {
        let missing = |_| RuntimeError::Failed(format!("the machine's connection has no {name}"));
        Reflect::get(&streams, &name.into()).map_err(missing)
    };
    Ok(Connection {
        input: bytes::from_js(field("readable")?),
        output: bytes::write_to_js(field("writable")?),
    })
}

impl JsRuntime {
    async fn call(
        &self,
        method: &'static str,
        arguments: &[JsValue],
    ) -> Result<JsValue, RuntimeError> {
        match wci_js::call(&self.0, method, arguments).await {
            Some(result) => result.map_err(|error| failed(&error)),
            None => Err(RuntimeError::Unsupported(method)),
        }
    }

    /// Also reads the result.
    async fn ask<T: DeserializeOwned>(
        &self,
        method: &'static str,
        arguments: &[JsValue],
    ) -> Result<T, RuntimeError> {
        let result = self.call(method, arguments).await?;
        wci_js::from_js(&result).map_err(|error| {
            RuntimeError::Failed(format!("the machine's answer to {method} is not valid: {error}"))
        })
    }

    async fn tell(&self, method: &'static str, arguments: &[JsValue]) -> Result<(), RuntimeError> {
        self.call(method, arguments).await.map(|_| ())
    }

    async fn start_program(
        &self,
        method: &'static str,
        arguments: &[JsValue],
    ) -> Result<JsProcess, RuntimeError> {
        let handle = self.call(method, arguments).await?;
        let pid = Reflect::get(&handle, &"pid".into()).ok().and_then(|pid| pid.as_f64());
        let run = Reflect::get(&handle, &"run".into()).ok().and_then(|run| run.as_f64());
        Ok(JsProcess {
            handle,
            pid: pid.unwrap_or_default() as u32,
            run: run.unwrap_or_default() as u32,
        })
    }
}

impl Runtime for JsRuntime {
    type Process = JsProcess;

    async fn info(&self) -> Result<MachineInfo, RuntimeError> {
        self.ask("info", &[]).await
    }

    async fn machine_limits(&self) -> Result<MachineLimits, RuntimeError> {
        self.ask("machineLimits", &[]).await
    }

    async fn set_machine_limits(
        &self,
        limits: Option<MachineLimits>,
    ) -> Result<bool, RuntimeError> {
        self.ask("setMachineLimits", &[wci_js::to_js(&limits)]).await
    }

    async fn create(&self, container: &ContainerSpec) -> Result<(), RuntimeError> {
        self.tell("create", &[wci_js::to_js(container)]).await
    }

    async fn start(&self, container: &ContainerSpec) -> Result<JsProcess, RuntimeError> {
        self.start_program("start", &[wci_js::to_js(container)]).await
    }

    async fn exec(&self, container: &str, program: &Program) -> Result<JsProcess, RuntimeError> {
        self.start_program("exec", &[container.into(), wci_js::to_js(program)]).await
    }

    async fn remove(&self, container: &str) -> Result<(), RuntimeError> {
        self.tell("remove", &[container.into()]).await
    }

    async fn remove_volume(&self, volume: &str) -> Result<(), RuntimeError> {
        self.tell("removeVolume", &[volume.into()]).await
    }

    async fn stored_volumes(&self) -> Result<Vec<String>, RuntimeError> {
        self.ask("storedVolumes", &[]).await
    }

    async fn copy_files(&self, from: &Place, to: &Place) -> Result<(), RuntimeError> {
        self.tell("copyFiles", &[wci_js::to_js(from), wci_js::to_js(to)]).await
    }

    async fn rescue_volume(&self, from: &str, to: &str) -> Result<Rescued, RuntimeError> {
        self.ask("rescueVolume", &[from.into(), to.into()]).await
    }

    async fn seal_volume(&self, volume: &str, key: Option<&[u8]>) -> Result<(), RuntimeError> {
        let key = key.map_or(JsValue::NULL, |key| Uint8Array::from(key).into());
        self.tell("sealVolume", &[volume.into(), key]).await
    }

    async fn rescue_container(&self, container: &str) -> Result<Rescued, RuntimeError> {
        self.ask("rescueContainer", &[container.into()]).await
    }

    async fn mount(&self, container: &str, mount: &Mount) -> Result<(), RuntimeError> {
        self.tell("mount", &[container.into(), wci_js::to_js(mount)]).await
    }

    async fn unmount(&self, container: &str, target: &str) -> Result<(), RuntimeError> {
        self.tell("unmount", &[container.into(), target.into()]).await
    }

    async fn next_client(&self) -> Result<Client, RuntimeError> {
        let client = self.call("nextClient", &[]).await?;
        let missing = |name| RuntimeError::Failed(format!("the machine's client has no {name}"));
        let program = Reflect::get(&client, &"program".into()).map_err(|_| missing("program"))?;
        Ok(Client {
            container: wci_js::text(&client, "container").ok_or_else(|| missing("container"))?,
            program: wci_js::from_js(&program).map_err(|_| missing("program"))?,
            to: match wci_js::text(&client, "to").as_deref() {
                Some("signIn") => To::SignIn,
                Some("sshAgent") => To::SshAgent,
                _ => To::Api,
            },
            connection: connection(client)?,
        })
    }

    async fn connect(&self, container: &str, port: u16) -> Result<Connection, RuntimeError> {
        let options = wci_js::to_js(&json!({ "loopback": true }));
        let answer = self.call("connect", &[container.into(), port.into(), options]).await;
        answer.and_then(connection)
    }

    async fn listen(
        &self,
        container: &str,
        place: &ServerPlace,
    ) -> Result<Listening, RuntimeError> {
        let server = self.call("listen", &[container.into(), wci_js::to_js(place)]).await?;
        let port = wci_js::number(&server, "port").map(|port| port as u16);
        let server = JsServer(server);
        let next = |server: JsServer| async {
            // Without another one, the container has ended.
            let streams = wci_js::call(&server.0, "next", &[]).await?.ok()?;
            Some((connection(streams).ok()?, server))
        };
        Ok(Listening { port, connections: stream::unfold(server, next).boxed_local() })
    }

    async fn pause(&self, container: &str) -> Result<(), RuntimeError> {
        self.tell("pause", &[container.into()]).await
    }

    async fn unpause(&self, container: &str) -> Result<(), RuntimeError> {
        self.tell("unpause", &[container.into()]).await
    }

    async fn update(&self, container: &str, limits: &Limits) -> Result<(), RuntimeError> {
        self.tell("update", &[container.into(), wci_js::to_js(limits)]).await
    }

    async fn closed_ports(&self) -> BTreeMap<String, Vec<String>> {
        // A machine without a computer around it has none.
        self.ask("closedPorts", &[]).await.unwrap_or_default()
    }

    async fn join_network(
        &self,
        container: &str,
        connection: &NetworkConnection,
    ) -> Result<(), RuntimeError> {
        self.tell("joinNetwork", &[container.into(), wci_js::to_js(connection)]).await
    }

    async fn leave_network(&self, container: &str, network: &str) -> Result<(), RuntimeError> {
        self.tell("leaveNetwork", &[container.into(), network.into()]).await
    }

    async fn usage(&self, container: &str) -> Result<Usage, RuntimeError> {
        self.ask("usage", &[container.into()]).await
    }

    async fn processes(&self, container: &str) -> Result<Vec<ProcessInfo>, RuntimeError> {
        self.ask("processes", &[container.into()]).await
    }

    async fn live(&self, after: Option<u64>) -> Result<LivePicture, RuntimeError> {
        self.ask("live", &[after.map(|after| after as f64).into()]).await
    }

    async fn stat(&self, place: &Place, path: &str) -> Result<Option<FileInfo>, RuntimeError> {
        self.ask("stat", &[wci_js::to_js(place), path.into()]).await
    }

    async fn list_files(
        &self,
        place: &Place,
        path: &str,
    ) -> Result<Vec<FolderEntry>, RuntimeError> {
        self.ask("listFiles", &[wci_js::to_js(place), path.into()]).await
    }

    async fn read_files(
        &self,
        place: &Place,
        path: &str,
        name: &str,
    ) -> Result<Bytes, RuntimeError> {
        let arguments = [wci_js::to_js(place), path.into(), name.into()];
        self.call("readFiles", &arguments).await.map(bytes::from_js)
    }

    async fn follow_files(&self, place: &Place, files: bool) -> Result<Bytes, RuntimeError> {
        let arguments = if files {
            vec![wci_js::to_js(place), wci_js::to_js(&serde_json::json!({ "files": true }))]
        } else {
            vec![wci_js::to_js(place)]
        };
        self.call("followFiles", &arguments).await.map(bytes::from_js)
    }

    async fn write_files(
        &self,
        place: &Place,
        path: &str,
        archive: Bytes,
        keep_kind: bool,
        rollback: bool,
    ) -> Result<(), RuntimeError> {
        let options =
            wci_js::to_js(&serde_json::json!({ "keepKind": keep_kind, "rollback": rollback }));
        let arguments = [wci_js::to_js(place), path.into(), bytes::to_js(archive), options];
        self.tell("writeFiles", &arguments).await
    }

    async fn write_file(
        &self,
        place: &Place,
        path: &str,
        data: Bytes,
        owner: Owner,
    ) -> Result<(), RuntimeError> {
        let arguments =
            [wci_js::to_js(place), path.into(), bytes::to_js(data), wci_js::to_js(&owner)];
        self.tell("writeFile", &arguments).await
    }

    async fn edit_files(
        &self,
        place: &Place,
        path: &str,
        edit: FileEdit,
    ) -> Result<Option<String>, RuntimeError> {
        self.ask("editFiles", &[wci_js::to_js(place), path.into(), wci_js::to_js(&edit)]).await
    }

    async fn compare_files(
        &self,
        place: &Place,
        path: &str,
        target: &Place,
        to: &str,
        moving: bool,
    ) -> Result<FileRelation, RuntimeError> {
        let args =
            [wci_js::to_js(place), path.into(), wci_js::to_js(target), to.into(), moving.into()];
        self.ask("compareFiles", &args).await
    }

    async fn move_file(
        &self,
        place: &Place,
        path: &str,
        to: &str,
        how: MoveFile,
    ) -> Result<(), RuntimeError> {
        let args = [wci_js::to_js(place), path.into(), to.into(), wci_js::to_js(&how)];
        self.tell("moveFile", &args).await
    }

    async fn remove_files(&self, place: &Place, path: &str) -> Result<(), RuntimeError> {
        self.tell("removeFiles", &[wci_js::to_js(place), path.into()]).await
    }

    async fn changes(&self, container: &str) -> Result<Vec<FileChange>, RuntimeError> {
        self.ask("changes", &[container.into()]).await
    }

    async fn read_layer(&self, container: &str) -> Result<Bytes, RuntimeError> {
        self.call("readLayer", &[container.into()]).await.map(bytes::from_js)
    }

    async fn size(&self, container: &str) -> Result<u64, RuntimeError> {
        self.ask("size", &[container.into()]).await
    }

    async fn volume_size(&self, volume: &str) -> Result<u64, RuntimeError> {
        self.ask("volumeSize", &[volume.into()]).await
    }

    async fn stored(&self) -> Result<Vec<Stored>, RuntimeError> {
        // Null if it has everything in memory.
        let stored: Option<_> = self.ask("stored", &[]).await?;
        stored.ok_or(RuntimeError::Unsupported("stored"))
    }

    async fn forget_programs(&self) -> Result<(), RuntimeError> {
        self.ask("forgetPrograms", &[]).await
    }

    async fn set_disk_size(&self, size: Option<f64>) -> Result<MachineSpace, RuntimeError> {
        self.ask("setDiskSize", &[wci_js::to_js(&size)]).await
    }

    async fn save_again(&self) -> Result<MachineSpace, RuntimeError> {
        self.ask("saveAgain", &[]).await
    }

    async fn download(&self, url: &str, with_data: bool) -> Result<WebFile, RuntimeError> {
        #[derive(Deserialize)]
        struct About {
            status: u16,
            etag: Option<String>,
            modified: Option<i64>,
            size: u64,
        }
        let cancel = Cancel::default();
        let method = if with_data { "GET" } else { "HEAD" };
        let answer = self.call("download", &[url.into(), method.into(), cancel.signal()]).await?;
        let About { status, etag, modified, size } = wci_js::from_js(&answer).map_err(|error| {
            RuntimeError::Failed(format!("the machine's answer to download is not valid: {error}"))
        })?;
        let data = Reflect::get(&answer, &"data".into()).unwrap_or_default();
        let data = bytes::from_js(data).map(move |piece| {
            // Whoever does not want the rest ends the request.
            let _ = &cancel;
            piece
        });
        Ok(WebFile { status, etag, modified, size, data: data.boxed_local() })
    }

    async fn begin_checkpoint(
        &self,
        options: &BeginCheckpoint,
    ) -> Result<Option<PreparedCheckpoint>, RuntimeError> {
        let result = self.call("beginCheckpoint", &[wci_js::to_js(options)]).await?;
        if result.is_null() || result.is_undefined() {
            return Ok(None);
        }
        match wci_js::from_js(&result) {
            Ok(prepared) => Ok(Some(prepared)),
            Err(error) => {
                // A machine with an older response shape can still be holding a valid transaction.
                let mut message = format!("Invalid beginCheckpoint response: {error}");
                if let Some(id) = wci_js::number(&result, "id")
                    && let Err(error) = self.abort_checkpoint(id as u64).await
                {
                    message.push_str(&format!(". Checkpoint abort failed: {}", error.message()));
                }
                Err(RuntimeError::Failed(message))
            }
        }
    }

    async fn commit_checkpoint(
        &self,
        id: u64,
        engine: &[u8],
    ) -> Result<SavedCheckpoint, RuntimeError> {
        let result = self
            .call(
                "commitCheckpoint",
                &[JsValue::from_f64(id as f64), Uint8Array::from(engine).into()],
            )
            .await?;
        wci_js::from_js(&result).map_err(|error| {
            RuntimeError::Failed(format!(
                "the machine's answer to commitCheckpoint is not valid: {error}"
            ))
        })
    }

    async fn abort_checkpoint(&self, id: u64) -> Result<(), RuntimeError> {
        self.tell("abortCheckpoint", &[JsValue::from_f64(id as f64)]).await
    }

    async fn restore_checkpoint(
        &self,
        expected_generation: Option<u64>,
    ) -> Result<RestoredCheckpoint, RuntimeError> {
        let js_options = js_sys::Object::new();
        let _ = Reflect::set(
            &js_options,
            &"engineFormatVersion".into(),
            &JsValue::from_f64(wci_core::ENGINE_CHECKPOINT_FORMAT_VERSION as f64),
        );
        if let Some(generation) = expected_generation {
            let _ = Reflect::set(
                &js_options,
                &"expectedGeneration".into(),
                &JsValue::from_f64(generation as f64),
            );
        }
        let result = self.call("restoreCheckpoint", &[js_options.into()]).await?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Answer {
            generation: u64,
            saved_at: u64,
            pause: f64,
            containers: Vec<String>,
            runs: Vec<RestoredRun>,
            lost: Vec<u32>,
        }
        let answer: Answer = match wci_js::from_js(&result) {
            Ok(answer) => answer,
            Err(error) => {
                let mut message = format!("Invalid restoreCheckpoint response: {error}");
                if let Err(error) = self.abort_restore().await {
                    message.push_str(&format!(". Restore abort failed: {}", error.message()));
                }
                return Err(RuntimeError::Failed(message));
            }
        };
        let engine = Reflect::get(&result, &"engine".into())
            .ok()
            .filter(|value| !value.is_null() && !value.is_undefined())
            .map(|value| Uint8Array::new(&value).to_vec());
        Ok(RestoredCheckpoint {
            generation: answer.generation,
            saved_at: answer.saved_at,
            pause: answer.pause,
            containers: answer.containers,
            runs: answer.runs,
            lost: answer.lost,
            engine,
        })
    }

    async fn finish_restore(&self) -> Result<(), RuntimeError> {
        self.tell("finishRestore", &[]).await
    }

    async fn abort_restore(&self) -> Result<(), RuntimeError> {
        self.tell("abortRestore", &[]).await
    }

    async fn program(&self, run: u32, pid: u32) -> Result<JsProcess, RuntimeError> {
        self.start_program("program", &[run.into(), pid.into()]).await
    }
}

impl JsProcess {
    /// If this fails, the machine is gone, and `exit` says so.
    async fn call(&self, method: &str, arguments: &[JsValue]) -> Option<JsValue> {
        wci_js::call(&self.handle, method, arguments).await?.ok()
    }
}

impl Process for JsProcess {
    fn pid(&self) -> u32 {
        self.pid
    }

    fn run(&self) -> u32 {
        self.run
    }

    async fn output(&self) -> Option<Output> {
        let piece = self.call("output", &[]).await.filter(JsValue::is_object)?;
        let is_error = wci_js::text(&piece, "stream").as_deref() == Some("stderr");
        let data = Reflect::get(&piece, &"data".into()).ok()?;
        let at = wci_js::number(&piece, "at").unwrap_or_default() as u64;
        Some(Output {
            stream: if is_error { Stream::Stderr } else { Stream::Stdout },
            data: Uint8Array::new(&data).to_vec(),
            at,
        })
    }

    async fn input(&self, data: Vec<u8>) {
        self.call("input", &[Uint8Array::from(&data[..]).into()]).await;
    }

    async fn end_input(&self) {
        self.call("endInput", &[]).await;
    }

    async fn signal(&self, signal: u8) {
        self.call("signal", &[signal.into()]).await;
    }

    async fn resize(&self, size: TerminalSize) {
        self.call("resize", &[wci_js::to_js(&size)]).await;
    }

    async fn exit(&self) -> Exit {
        let exit = self.call("exit", &[]).await.and_then(|exit| wci_js::from_js(&exit).ok());
        exit.unwrap_or(Exit {
            code: LOST,
            out_of_memory: false,
            memory_limit: false,
            is_lost: true,
        })
    }
}

/// If the machine is in another thread, its side has to know when nobody needs the program any
/// more. See `core/web/remote.ts`.
impl Drop for JsProcess {
    fn drop(&mut self) {
        tell_now(&self.handle, "release");
    }
}

/// A socket in a container whose other side is here.
struct JsServer(JsValue);

impl Drop for JsServer {
    fn drop(&mut self) {
        tell_now(&self.0, "close");
        tell_now(&self.0, "release");
    }
}

/// Calls a method, if there is one, and does not wait for it.
fn tell_now(object: &JsValue, method: &str) {
    if let Ok(method) = Reflect::get(object, &method.into())
        && let Some(method) = method.dyn_ref::<js_sys::Function>()
    {
        let _ = method.call0(object);
    }
}
