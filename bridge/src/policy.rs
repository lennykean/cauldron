//! Which addresses a client may reach.
//!
//! The bridge runs inside the user's network, so without a check any container could reach the
//! router, a NAS or a service that only listens on this PC. Everything that is not on the public
//! internet is blocked unless the user allows it.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

/// An IPv4 address range such as `192.168.1.0/24`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    network: u32,
    prefix: u8,
}

impl Range {
    const fn new(a: u8, b: u8, c: u8, d: u8, prefix: u8) -> Self {
        Range {
            network: u32::from_be_bytes([a, b, c, d]),
            prefix,
        }
    }

    fn mask(self) -> u32 {
        (u32::MAX)
            .checked_shl(32 - u32::from(self.prefix))
            .unwrap_or(0)
    }

    fn contains(self, ip: Ipv4Addr) -> bool {
        u32::from(ip) & self.mask() == self.network & self.mask()
    }
}

impl FromStr for Range {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, String> {
        let (ip, prefix) = text.split_once('/').unwrap_or((text, "32"));
        let ip: Ipv4Addr = ip
            .parse()
            .map_err(|_| format!("{text:?} is not an IPv4 address or range"))?;
        let prefix: u8 = prefix
            .parse()
            .ok()
            .filter(|p| *p <= 32)
            .ok_or_else(|| format!("{text:?} has a bad prefix length"))?;
        let range = Range {
            network: ip.into(),
            prefix,
        };
        if range.network & !range.mask() != 0 {
            let start = Ipv4Addr::from(range.network & range.mask());
            return Err(format!(
                "{text:?} is not a range. Did you mean {start}/{prefix}?"
            ));
        }
        Ok(range)
    }
}

/// Ranges that the user can allow.
const LOCAL: &[(Range, &str)] = &[
    (Range::new(10, 0, 0, 0, 8), "a private address"),
    (Range::new(100, 64, 0, 0, 10), "a shared private address"),
    (Range::new(127, 0, 0, 0, 8), "a loopback address"),
    (Range::new(169, 254, 0, 0, 16), "a link-local address"),
    (Range::new(172, 16, 0, 0, 12), "a private address"),
    (Range::new(192, 0, 0, 0, 24), "a reserved address"),
    (Range::new(192, 0, 2, 0, 24), "a reserved address"),
    (Range::new(192, 168, 0, 0, 16), "a private address"),
    (Range::new(198, 18, 0, 0, 15), "a reserved address"),
    (Range::new(198, 51, 100, 0, 24), "a reserved address"),
    (Range::new(203, 0, 113, 0, 24), "a reserved address"),
];

/// Ranges that are never forwarded. A socket cannot do anything sensible with them, and some would
/// be harmful: Linux treats 0.0.0.0 as this PC, and multicast reaches the router's UPnP service.
const NEVER: &[(Range, &str)] = &[
    (Range::new(0, 0, 0, 0, 8), "not a usable address"),
    (Range::new(224, 0, 0, 0, 4), "a multicast address"),
    (Range::new(240, 0, 0, 0, 4), "not a usable address"),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Blocked {
    /// Reads as "<address> is <what>".
    pub what: &'static str,
    /// Whether an option exists to allow it.
    pub can_allow: bool,
}

impl fmt::Display for Blocked {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.what)
    }
}

#[derive(Clone, Debug, Default)]
pub struct Policy {
    /// Allow every range in [`LOCAL`], and this PC's own addresses.
    pub allow_private: bool,
    /// Allow only these ranges.
    pub allow: Vec<Range>,
    /// Ports of this PC that no option opens, such as that of the server of Cauldron's page. It
    /// cannot tell a container from the page.
    pub closed: Vec<u16>,
}

impl Policy {
    /// Checks an address by its number alone.
    pub fn check(&self, ip: Ipv4Addr) -> Result<(), Blocked> {
        if let Some((_, what)) = NEVER.iter().find(|(range, _)| range.contains(ip)) {
            return Err(Blocked {
                what,
                can_allow: false,
            });
        }
        if self.allows(ip) {
            return Ok(());
        }
        match LOCAL.iter().find(|(range, _)| range.contains(ip)) {
            Some((_, what)) => Err(Blocked {
                what,
                can_allow: true,
            }),
            None => Ok(()),
        }
    }

    /// Checks an address before the bridge opens a socket to it. Pings have no port.
    ///
    /// This also catches public addresses that belong to this PC, as on a server. Traffic to them
    /// never leaves the PC, so the firewall treats it like loopback.
    pub fn check_destination(&self, ip: Ipv4Addr, port: Option<u16>) -> Result<(), Blocked> {
        self.check(ip)?;
        let is_own = || ip.is_loopback() || crate::net::is_own_address(ip);
        if port.is_some_and(|port| self.closed.contains(&port)) && is_own() {
            return Err(Blocked {
                what: "this PC, and Cauldron itself uses the port",
                can_allow: false,
            });
        }
        if !self.allows(ip) && is_own() {
            return Err(Blocked {
                what: "one of this PC's own addresses",
                can_allow: true,
            });
        }
        Ok(())
    }

    /// Checks an address in a DNS answer.
    pub fn check_answer(&self, ip: IpAddr) -> Result<(), Blocked> {
        match ip {
            IpAddr::V4(ip) => self.check(ip),
            IpAddr::V6(ip) => self.check_v6(ip),
        }
    }

    fn allows(&self, ip: Ipv4Addr) -> bool {
        self.allow_private || self.allow.iter().any(|range| range.contains(ip))
    }

    /// The link does not carry IPv6. This only keeps local addresses out of DNS answers.
    fn check_v6(&self, ip: Ipv6Addr) -> Result<(), Blocked> {
        if let Some(inner) = embedded_v4(ip) {
            return self.check(inner);
        }
        let first = ip.segments()[0];
        let what = if ip.is_loopback() {
            "a loopback address"
        } else if ip.is_unspecified() {
            "not a usable address"
        } else if first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfec0 {
            "a private address"
        } else if first & 0xffc0 == 0xfe80 {
            "a link-local address"
        } else if first & 0xff00 == 0xff00 {
            "a multicast address"
        } else {
            return Ok(());
        };
        if self.allow_private {
            return Ok(());
        }
        Err(Blocked {
            what,
            can_allow: true,
        })
    }
}

/// The IPv4 address inside an IPv6 address, for the formats that lead to an IPv4 host.
fn embedded_v4(ip: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = ip.segments();
    let pair = |high: u16, low: u16| Ipv4Addr::from((u32::from(high) << 16) | u32::from(low));
    match s {
        [0, 0, 0, 0, 0, 0, 0, 0 | 1] => None,
        // Mapped (::ffff:a.b.c.d), the old compatible form (::a.b.c.d), and NAT64.
        [0, 0, 0, 0, 0, 0xffff | 0, high, low] => Some(pair(high, low)),
        [0x64, 0xff9b, 0, 0, 0, 0, high, low] => Some(pair(high, low)),
        // 6to4
        [0x2002, high, low, ..] => Some(pair(high, low)),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn blocked(policy: &Policy, ip: &str) -> bool {
        policy.check_answer(ip.parse().unwrap()).is_err()
    }

    #[test]
    fn blocks_local_addresses_by_default() {
        let policy = Policy::default();
        for ip in [
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.255.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.0.1",
            "198.18.0.1",
            "198.19.255.255",
            "0.0.0.0",
            "0.1.2.3",
            "224.0.0.251",
            "239.255.255.250",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(blocked(&policy, ip), "{ip} should be blocked");
        }
    }

    #[test]
    fn allows_public_addresses() {
        let policy = Policy::default();
        for ip in [
            "1.1.1.1",
            "9.255.255.255",
            "11.0.0.0",
            "100.63.255.255",
            "100.128.0.0",
            "126.255.255.255",
            "128.0.0.0",
            "169.253.255.255",
            "172.15.255.255",
            "172.32.0.0",
            "192.167.255.255",
            "192.169.0.0",
            "198.17.255.255",
            "198.20.0.0",
            "223.255.255.255",
            "2606:4700:4700::1111",
        ] {
            assert!(!blocked(&policy, ip), "{ip} should be allowed");
        }
    }

    #[test]
    fn blocks_ipv6_forms_of_local_addresses() {
        let policy = Policy::default();
        for ip in [
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.1",
            "::10.0.0.1",
            "64:ff9b::a00:1",
            "2002:c0a8:0101::1",
            "fd12:3456::1",
            "fe80::1",
            "ff02::fb",
        ] {
            assert!(blocked(&policy, ip), "{ip} should be blocked");
        }
        assert!(!blocked(&policy, "::ffff:1.1.1.1"));
    }

    #[test]
    fn options_open_only_what_they_say() {
        let one = Policy {
            allow: vec!["192.168.1.0/24".parse().unwrap()],
            ..Policy::default()
        };
        assert!(!blocked(&one, "192.168.1.10"));
        assert!(blocked(&one, "192.168.2.10"));
        assert!(blocked(&one, "10.0.0.1"));

        let all = Policy {
            allow_private: true,
            ..Policy::default()
        };
        assert!(!blocked(&all, "10.0.0.1"));
        assert!(!blocked(&all, "127.0.0.1"));
        assert!(!blocked(&all, "fd12:3456::1"));
        // These stay blocked whatever the user allows.
        assert!(blocked(&all, "0.0.0.0"));
        assert!(blocked(&all, "239.255.255.250"));
        assert!(blocked(&all, "255.255.255.255"));
    }

    #[test]
    fn some_ports_of_this_pc_stay_closed() {
        let policy = Policy {
            allow_private: true,
            closed: vec![2739],
            ..Policy::default()
        };
        let check = |ip: Ipv4Addr, port| policy.check_destination(ip, port).is_ok();
        assert!(!check(Ipv4Addr::LOCALHOST, Some(2739)));
        assert!(!check(Ipv4Addr::new(127, 0, 0, 2), Some(2739)));
        assert!(check(Ipv4Addr::LOCALHOST, Some(5432)));
        assert!(check(Ipv4Addr::LOCALHOST, None));
        // Another PC can use the same port for something else.
        assert!(check(Ipv4Addr::new(192, 0, 2, 1), Some(2739)));
    }

    #[test]
    fn parses_ranges() {
        assert_eq!("10.0.0.0/8".parse(), Ok(Range::new(10, 0, 0, 0, 8)));
        assert_eq!("10.1.2.3".parse(), Ok(Range::new(10, 1, 2, 3, 32)));
        assert_eq!("0.0.0.0/0".parse(), Ok(Range::new(0, 0, 0, 0, 0)));
        assert!("10.0.0.1/8".parse::<Range>().is_err());
        assert!("10.0.0.0/33".parse::<Range>().is_err());
        assert!("fd00::/8".parse::<Range>().is_err());
        assert!("nas.local".parse::<Range>().is_err());
    }
}
