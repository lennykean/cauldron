//! The older way to ask for network interfaces: `ioctl` on any socket.

use super::messages::Words;
use crate::abi::*;
use crate::gossamer::interfaces::Interface;
use crate::gossamer::netlink::{Description, each_link};
use crate::gossamer::socket::{Family, Socket};
use crate::program::Address;
use crate::{Error, Result};

const GET_NAME: u32 = 0x8910;
const GET_LIST: u32 = 0x8912;
const GET_FLAGS: u32 = 0x8913;
const GET_ADDRESS: u32 = 0x8915;
const GET_DESTINATION: u32 = 0x8917;
const GET_BROADCAST: u32 = 0x8919;
const GET_MASK: u32 = 0x891b;
const GET_METRIC: u32 = 0x891d;
const GET_MTU: u32 = 0x8921;
const GET_HARDWARE: u32 = 0x8927;
const GET_INDEX: u32 = 0x8933;
const GET_QUEUE: u32 = 0x8942;
const ETHTOOL: u32 = 0x8946;
/// The first and the last request about interfaces, routes and ARP.
const FIRST: u32 = 0x890b;
const LAST: u32 = 0x89a3;

/// Where the value is in Linux's `struct ifreq`, behind the name. The structure has
/// 40 bytes in a 64-bit program.
const VALUE: u32 = 16;
const SIZE: u32 = 40;

/// Finds an interface and does something with it.
fn find<T>(
    socket: &Socket,
    matches: impl Fn(u32, &Description) -> bool,
    mut act: impl FnMut(u32, &Description, Option<&Interface>) -> Result<T>,
) -> Result<T> {
    let mut result = Err(Error(ENODEV));
    each_link(socket.stack, |index, link, interface| {
        if matches(index, link) {
            result = act(index, link, interface);
        }
        Ok(())
    })?;
    result
}

/// An IPv4 address as `struct sockaddr`.
fn name_of(address: u32) -> [u8; 16] {
    let mut name = [0; 16];
    name[..2].copy_from_slice(&2u16.to_ne_bytes());
    name[4..8].copy_from_slice(&address.to_be_bytes());
    name
}

fn address_of(interface: Option<&Interface>) -> u32 {
    interface.map_or(0x7f00_0001, |interface| interface.address)
}

/// `ioctl` with one of these requests. `at` is the structure that belongs to it.
pub fn control(socket: &Socket, request: u32, at: Address) -> Result<i64> {
    let value = at.add(VALUE);
    match request {
        GET_LIST => return list(socket, at),
        GET_NAME => {
            let wanted = value.read::<u32>()?;
            find(socket, |index, _| index == wanted, |_, link, _| at.write(&link.name))?;
            return Ok(0);
        }
        GET_ADDRESS | GET_DESTINATION | GET_BROADCAST | GET_MASK if socket.family != Family::Ip4 => {
            return Err(Error(ENOTTY));
        }
        GET_FLAGS | GET_ADDRESS | GET_DESTINATION | GET_BROADCAST | GET_MASK | GET_METRIC | GET_MTU
        | GET_HARDWARE | GET_INDEX | GET_QUEUE | ETHTOOL => {}
        FIRST..=LAST => return Err(Error(EPERM)), // Changes, which containers may not make.
        _ => return Err(Error(ENOTTY)),
    }
    let text = at.read::<[u8; 16]>()?;
    // The name of an alias, such as eth0:1, means the interface itself.
    let wanted = text.split(|&byte| byte == 0 || byte == b':').next().unwrap_or(&[]);
    find(
        socket,
        |_, link| link.name() == wanted,
        |index, link, interface| match request {
            GET_FLAGS => value.write(&(link.flags as u16)),
            GET_ADDRESS | GET_DESTINATION => value.write(&name_of(address_of(interface))),
            GET_BROADCAST => value.write(&name_of(interface.map_or(0, Interface::broadcast))),
            GET_MASK => value.write(&name_of(interface.map_or(0xff00_0000, Interface::mask))),
            GET_METRIC => value.write(&0u32),
            GET_MTU => value.write(&link.mtu),
            GET_INDEX => value.write(&index),
            GET_QUEUE => value.write(&1000u32),
            GET_HARDWARE => {
                let mut name = [0; 16];
                name[..2].copy_from_slice(&link.kind.to_ne_bytes());
                name[2..8].copy_from_slice(&link.mac);
                value.write(&name)
            }
            _ => Err(Error(EOPNOTSUPP)),
        },
    )
    .map(|()| 0)
}

/// Fills in `struct ifconf`: the length of a list, and where it goes. Without a
/// list, the program only wants to know how long it would be.
fn list(socket: &Socket, at: Address) -> Result<i64> {
    let room = u32::try_from(at.read::<i32>()?).map_err(|_| Error(EINVAL))?;
    let to = Address::of(at.add(Words::Long.piece_size() / 2).read::<u64>()?)?;
    let mut len = 0;
    each_link(socket.stack, |_, link, interface| {
        if to != Address::NULL {
            if len + SIZE > room {
                return Ok(());
            }
            let mut entry = [0; SIZE as usize];
            entry[..16].copy_from_slice(&link.name);
            entry[16..32].copy_from_slice(&name_of(address_of(interface)));
            to.add(len).write(&entry)?;
        }
        len += SIZE;
        Ok(())
    })?;
    at.write(&len).map(|()| 0)
}
