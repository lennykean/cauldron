//! One TLS connection per instance of bridge-client.wasm, driven by machine/src/tls.ts.
//! Only the encrypted side passes through the bridge. Rustls checks the server name,
//! certificate chain and validity times before the page sends an HTTP request.

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore};
use std::cell::RefCell;
use std::error::Error;
use std::io::{Read, Write};
use std::sync::Arc;

#[link(wasm_import_module = "tls")]
unsafe extern "C" {
    safe fn encrypted(data: *const u8, length: usize);
    safe fn clear(data: *const u8, length: usize);
    safe fn failed(data: *const u8, length: usize);
}

thread_local! {
    static INPUT: RefCell<[u8; 16384]> = const { RefCell::new([0; 16384]) };
    static CONNECTION: RefCell<Option<ClientConnection>> = const { RefCell::new(None) };
}

/// Space for a hostname, received records or an outgoing chunk.
#[unsafe(no_mangle)]
pub extern "C" fn tls_input() -> *mut u8 {
    INPUT.with_borrow_mut(|bytes| bytes.as_mut_ptr())
}

/// Returns 0 during the handshake, 1 when ready, 2 on close_notify and -1 on error.
#[unsafe(no_mangle)]
pub extern "C" fn tls_step(action: u32, size: usize) -> i32 {
    let result = INPUT.with_borrow(|bytes| step(action, &bytes[..size]));
    result.unwrap_or_else(|error| {
        let text = error.to_string();
        failed(text.as_ptr(), text.len());
        -1
    })
}

fn step(action: u32, mut data: &[u8]) -> Result<i32, Box<dyn Error>> {
    if action == 0 {
        let host = ServerName::try_from(str::from_utf8(data)?.to_owned())?;
        // ring runs on wasm32-wasip1. It does not offer post-quantum key exchange.
        #[allow(deprecated)]
        let config =
            ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
                .with_safe_default_protocol_versions()?
                .with_root_certificates(RootCertStore::from_iter(
                    webpki_roots::TLS_SERVER_ROOTS.to_vec(),
                ))
                .with_no_client_auth();
        CONNECTION.set(Some(ClientConnection::new(Arc::new(config), host)?));
    }
    CONNECTION.with_borrow_mut(|slot| {
        let connection = slot.as_mut().unwrap();
        let mut closed = false;
        match action {
            0 => (),
            1 => {
                while !data.is_empty() {
                    if connection.read_tls(&mut data)? == 0 {
                        return Err("no progress reading TLS".into());
                    }
                    let state = connection.process_new_packets()?;
                    closed = state.peer_has_closed();
                    let len = state.plaintext_bytes_to_read();
                    if len > 0 {
                        let mut bytes = vec![0; len];
                        connection.reader().read_exact(&mut bytes)?;
                        clear(bytes.as_ptr(), len);
                    }
                }
            }
            2 => connection.writer().write_all(data)?,
            3 => connection.send_close_notify(),
            _ => unreachable!(),
        }
        let mut output = Vec::new();
        while connection.wants_write() {
            connection.write_tls(&mut output)?;
        }
        if !output.is_empty() {
            encrypted(output.as_ptr(), output.len());
        }
        Ok(if closed {
            2
        } else {
            i32::from(!connection.is_handshaking())
        })
    })
}
