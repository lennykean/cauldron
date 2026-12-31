//! The browser's end of the link to cauldron-bridge.
//!
//! It turns connections into IPv4 packets and back. `machine/src/bridge-link.ts` carries the packets
//! over a WebSocket, and gives the connections the form that the rest of the page uses.
//!
//! | File | Part |
//! |---|---|
//! | `link.rs` | Sorts packets by connection, and lets connections take turns with sending |
//! | `tcp.rs` | One TCP connection |
//! | `window.rs` | Keeps smoltcp from losing data |
//! | `packet.rs` | Reads packets, and builds those for UDP and ping |
//! | `buffers.rs` | Memory for connections |
//! | `exports.rs` | What JavaScript calls, and what it has to provide |

mod buffers;
#[cfg(target_arch = "wasm32")]
mod exports;
pub mod link;
mod packet;
pub mod tcp;
#[cfg(test)]
mod tests;

#[cfg(target_os = "wasi")]
mod tls;
mod window;
