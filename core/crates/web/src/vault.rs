//! Connects the engine to what keeps the person's logins secret. See `web/vault.ts`.

use js_sys::{Reflect, Uint8Array};
use wasm_bindgen::prelude::*;
use wci_core::host::{SshKey, Tried, Vault};
use wci_js::{call, message};

pub struct JsVault(pub JsValue);

impl JsVault {
    async fn change(&self, method: &str, parts: &[&[u8]]) -> Result<Vec<u8>, String> {
        let parts: Vec<JsValue> = parts.iter().map(|it| Uint8Array::from(*it).into()).collect();
        bytes_of(method, self.ask(method, &parts).await?)
    }

    async fn ask(&self, method: &str, arguments: &[JsValue]) -> Result<JsValue, String> {
        let result = call(&self.0, method, arguments).await;
        let result = result.ok_or_else(|| format!("there is no {method}"))?;
        result.map_err(|error| message(&error))
    }

    async fn ssh_key(&self, method: &str, arguments: &[JsValue]) -> Result<SshKey, String> {
        let key = self.ask(method, arguments).await?;
        let missing = |name: &str| format!("{method} has no {name}");
        let text = |name: &str| wci_js::text(&key, name).ok_or_else(|| missing(name));
        let public = Reflect::get(&key, &"publicKey".into()).map_err(|_| missing("publicKey"))?;
        let public = bytes_of(method, public)?;
        Ok(SshKey { secret: text("secret")?, public, comment: text("comment")? })
    }
}

fn bytes_of(method: &str, value: JsValue) -> Result<Vec<u8>, String> {
    let bytes: Uint8Array = value.dyn_into().map_err(|_| format!("{method} has no bytes"))?;
    Ok(bytes.to_vec())
}

impl Vault for JsVault {
    async fn seal(&self, data: Vec<u8>) -> Result<Vec<u8>, String> {
        self.change("seal", &[&data]).await
    }

    async fn unseal(&self, data: Vec<u8>) -> Result<Vec<u8>, String> {
        self.change("unseal", &[&data]).await
    }

    async fn lock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String> {
        self.change("lock", &[key, &data]).await
    }

    async fn unlock(&self, key: &[u8], data: Vec<u8>) -> Result<Vec<u8>, String> {
        self.change("unlock", &[key, &data]).await
    }

    async fn new_ssh_key(&self) -> Result<SshKey, String> {
        self.ssh_key("newSshKey", &[]).await
    }

    async fn read_ssh_key(&self, text: &str) -> Result<SshKey, String> {
        self.ssh_key("readSshKey", &[text.into()]).await
    }

    async fn sign_ssh(&self, secret: &str, data: &[u8], flags: u32) -> Result<Vec<u8>, String> {
        let arguments = [secret.into(), Uint8Array::from(data).into(), flags.into()];
        bytes_of("signSsh", self.ask("signSsh", &arguments).await?)
    }

    async fn is_ssh_signature(&self, key: &[u8], signature: &[u8], data: &[u8]) -> bool {
        let arguments = [key, signature, data].map(|it| Uint8Array::from(it).into());
        self.ask("isSshSignature", &arguments).await.is_ok_and(|answer| answer.is_truthy())
    }

    async fn try_git(&self, address: &str, write: bool, account: &str, secret: &str) -> Tried {
        let arguments = [address.into(), write.into(), account.into(), secret.into()];
        let answer = call(&self.0, "tryGit", &arguments).await.and_then(Result::ok);
        match answer.and_then(|answer| answer.as_string()).as_deref() {
            Some("works") => Tried::Works,
            Some("refused") => Tried::Refused,
            Some("hidden") => Tried::Hidden,
            _ => Tried::Unknown,
        }
    }
}
