//! Finds the name servers that the PC uses.

use std::net::SocketAddr;

#[cfg(unix)]
pub fn name_servers() -> Vec<SocketAddr> {
    let text = std::fs::read_to_string("/etc/resolv.conf").unwrap_or_default();
    parse_resolv_conf(&text)
}

#[cfg(unix)]
fn parse_resolv_conf(text: &str) -> Vec<SocketAddr> {
    use std::net::{IpAddr, Ipv6Addr, SocketAddrV6};
    text.lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            if words.next() != Some("nameserver") {
                return None;
            }
            let address = words.next()?;
            if let Ok(ip) = address.parse::<IpAddr>() {
                return Some(SocketAddr::new(ip, 53));
            }
            // A link-local address needs its interface, as in fe80::1%eth0.
            let (ip, interface) = address.split_once('%')?;
            let ip: Ipv6Addr = ip.parse().ok()?;
            let index = interface
                .parse()
                .ok()
                .or_else(|| interface_index(interface))?;
            Some(SocketAddrV6::new(ip, 53, 0, index).into())
        })
        .collect()
}

#[cfg(unix)]
fn interface_index(name: &str) -> Option<u32> {
    let name = std::ffi::CString::new(name).ok()?;
    // SAFETY: the name ends with a zero and outlives the call.
    let index = unsafe { libc::if_nametoindex(name.as_ptr()) };
    (index != 0).then_some(index)
}

/// Asks Windows for the name servers of every active network adapter. The adapter that leads to
/// the internet comes first.
#[cfg(windows)]
pub fn name_servers() -> Vec<SocketAddr> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV6};
    use std::ptr;
    use windows_sys::Win32::Foundation::{ERROR_BUFFER_OVERFLOW, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GAA_FLAG_SKIP_ANYCAST, GAA_FLAG_SKIP_FRIENDLY_NAME, GAA_FLAG_SKIP_MULTICAST,
        GetAdaptersAddresses, GetBestInterface, IP_ADAPTER_ADDRESSES_LH,
    };
    use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
    use windows_sys::Win32::Networking::WinSock::{
        AF_INET, AF_INET6, AF_UNSPEC, SOCKADDR_IN, SOCKADDR_IN6,
    };

    let flags = GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_FRIENDLY_NAME;
    let mut size: u32 = 16 * 1024;
    let mut buffer: Vec<u64> = Vec::new();
    let mut found: Vec<(bool, SocketAddr)> = Vec::new();

    // SAFETY: the buffer is as large as `size` says and aligned for the structures in it. The
    // system links the structures inside the buffer, which outlives every use of them.
    unsafe {
        // The list can grow between two calls, so try a few times.
        let mut status = ERROR_BUFFER_OVERFLOW;
        for _ in 0..4 {
            buffer.resize((size as usize).div_ceil(8), 0);
            status = GetAdaptersAddresses(
                u32::from(AF_UNSPEC),
                flags,
                ptr::null(),
                buffer.as_mut_ptr().cast(),
                &mut size,
            );
            if status != ERROR_BUFFER_OVERFLOW {
                break;
            }
        }
        if status != ERROR_SUCCESS {
            return Vec::new();
        }

        let mut best = 0;
        let internet = u32::from_ne_bytes([1, 1, 1, 1]);
        if GetBestInterface(internet, &mut best) != ERROR_SUCCESS {
            best = 0;
        }

        let mut adapter: *const IP_ADAPTER_ADDRESSES_LH = buffer.as_ptr().cast();
        while let Some(current) = adapter.as_ref() {
            adapter = current.Next;
            if current.OperStatus != IfOperStatusUp {
                continue;
            }
            let is_best = current.Anonymous1.Anonymous.IfIndex == best;
            let mut server = current.FirstDnsServerAddress;
            while let Some(entry) = server.as_ref() {
                server = entry.Next;
                let address = entry.Address.lpSockaddr;
                let address = match (*address).sa_family {
                    AF_INET => {
                        let v4 = &*address.cast::<SOCKADDR_IN>();
                        let ip = Ipv4Addr::from(v4.sin_addr.S_un.S_addr.to_ne_bytes());
                        SocketAddr::from((ip, 53))
                    }
                    AF_INET6 => {
                        let v6 = &*address.cast::<SOCKADDR_IN6>();
                        let ip = Ipv6Addr::from(v6.sin6_addr.u.Byte);
                        SocketAddrV6::new(ip, 53, 0, v6.Anonymous.sin6_scope_id).into()
                    }
                    _ => continue,
                };
                found.push((is_best, address));
            }
        }
    }
    order(found)
}

/// Puts the best adapter first, and drops repeated and placeholder addresses.
#[cfg(any(windows, test))]
fn order(mut found: Vec<(bool, SocketAddr)>) -> Vec<SocketAddr> {
    // Windows lists fec0:0:0:ffff::1 to ::3 for adapters without a name server.
    found.retain(|(_, address)| match address {
        SocketAddr::V6(v6) => v6.ip().segments()[..4] != [0xfec0, 0, 0, 0xffff],
        SocketAddr::V4(_) => true,
    });
    found.sort_by_key(|(is_best, _)| !is_best);
    let mut servers: Vec<SocketAddr> = Vec::new();
    for (_, address) in found {
        if !servers.contains(&address) {
            servers.push(address);
        }
    }
    servers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn reads_resolv_conf() {
        let text = "# comment\nsearch lan\nnameserver 192.168.1.1\n nameserver ::1\nnameserver\nnameserver fe80::1%3\noptions x\n";
        let servers: Vec<String> = parse_resolv_conf(text)
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(servers, ["192.168.1.1:53", "[::1]:53", "[fe80::1%3]:53"]);
    }

    #[cfg(unix)]
    #[test]
    fn finds_the_interface_of_a_name_server() {
        // Loopback always comes first.
        let name = if cfg!(target_os = "macos") {
            "lo0"
        } else {
            "lo"
        };
        let text = format!("nameserver fe80::1%{name}\nnameserver fe80::1%missing0\n");
        let servers: Vec<String> = parse_resolv_conf(&text)
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(servers, ["[fe80::1%1]:53"]);
    }

    #[test]
    fn puts_the_best_adapter_first() {
        let list = [
            (false, "10.0.0.1:53"),
            (true, "192.168.1.1:53"),
            (false, "[fec0:0:0:ffff::1]:53"),
            (true, "10.0.0.1:53"),
        ];
        let found = list.map(|(best, a)| (best, a.parse().unwrap())).to_vec();
        let servers: Vec<String> = order(found).iter().map(|s| s.to_string()).collect();
        assert_eq!(servers, ["192.168.1.1:53", "10.0.0.1:53"]);
    }
}
