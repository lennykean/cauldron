//! Answers the client's DNS queries with the PC's own name servers.
//!
//! Queries and answers pass through unchanged, so every record type works. The one exception are
//! addresses that the client may not reach. It gets an empty answer that says why, both when it
//! asks for the name of such an address, and when a name leads to one.

use std::io;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::policy::{Blocked, Policy};
use crate::{net, system};

/// How long to wait for one name server, and how often to go through the whole list.
const SERVER_TIMEOUT: Duration = Duration::from_secs(2);
const ROUNDS: usize = 2;
/// How long to remember the PC's name servers. They change when it joins another network.
const REMEMBER: Duration = Duration::from_secs(5);
/// How long a client may keep a DNS connection open without using it.
const IDLE: Duration = Duration::from_secs(10);

const HEADER: usize = 12;

/// Extended DNS errors (RFC 8914), which say more than a plain error code.
mod reason {
    pub const BLOCKED: u16 = 15;
    pub const NETWORK_ERROR: u16 = 23;
}

const NO_ERROR: u8 = 0;
const FORMAT_ERROR: u8 = 1;
const SERVER_FAILURE: u8 = 2;
const NO_SUCH_NAME: u8 = 3;
const NOT_IMPLEMENTED: u8 = 4;
const REFUSED: u8 = 5;

pub struct Dns {
    policy: Policy,
    /// Use this name server instead of the PC's own.
    fixed: Option<SocketAddr>,
    remembered: Mutex<Option<(Instant, Vec<SocketAddr>)>>,
}

#[derive(Clone, Copy)]
pub enum Over {
    Udp,
    Tcp,
}

impl Dns {
    pub fn new(policy: Policy, fixed: Option<SocketAddr>) -> Self {
        Dns {
            policy,
            fixed,
            remembered: Mutex::new(None),
        }
    }

    pub fn servers(&self) -> Vec<SocketAddr> {
        if let Some(server) = self.fixed {
            return vec![server];
        }
        let mut remembered = self.remembered.lock().unwrap();
        if let Some((since, servers)) = &*remembered
            && since.elapsed() < REMEMBER
        {
            return servers.clone();
        }
        let servers = system::name_servers();
        *remembered = Some((Instant::now(), servers.clone()));
        servers
    }

    /// Answers one query. Returns `None` if it is not a query at all.
    pub async fn answer(&self, query: &[u8], over: Over) -> Option<Vec<u8>> {
        if query.len() < HEADER || query[2] & 0x80 != 0 {
            return None;
        }
        if query[2] & 0x78 != 0 {
            return Some(reply(query, NOT_IMPLEMENTED, None));
        }
        let Some(question) = Question::read(query) else {
            return Some(reply(query, FORMAT_ERROR, None));
        };
        if let Some(ip) = question.reversed_address()
            && let Err(blocked) = self.policy.check_answer(ip)
        {
            let text = format!("{ip} is {blocked}");
            return Some(reply(query, NO_SUCH_NAME, Some((reason::BLOCKED, &text))));
        }

        let servers = self.servers();
        let mut best = None;
        let mut problem = String::from("this PC has no name servers");
        'search: for _ in 0..ROUNDS {
            for &server in &servers {
                let result = timeout(SERVER_TIMEOUT, async {
                    match over {
                        Over::Udp => ask_udp(server, query, &question).await,
                        Over::Tcp => ask_tcp(server, query, &question).await,
                    }
                });
                match result.await {
                    Ok(Ok(answer)) => {
                        let failed = matches!(answer[3] & 0x0f, SERVER_FAILURE | REFUSED);
                        best = Some(answer);
                        if !failed {
                            break 'search;
                        }
                    }
                    Ok(Err(error)) => problem = format!("name server {server}: {error}"),
                    Err(_) => problem = format!("name server {server} did not answer"),
                }
            }
        }
        let Some(answer) = best else {
            crate::say_once!("could not look up {}: {problem}", question.name);
            return Some(reply(
                query,
                SERVER_FAILURE,
                Some((reason::NETWORK_ERROR, &problem)),
            ));
        };
        Some(match check(answer, &self.policy) {
            Some(Checked::Fine(answer)) => answer,
            Some(Checked::Blocked(ip, blocked)) => {
                crate::say_once!(
                    "blocked the answer for {}: {ip} is {blocked}",
                    question.name
                );
                let text = format!("{ip} is {blocked}");
                reply(query, NO_ERROR, Some((reason::BLOCKED, &text)))
            }
            None => reply(
                query,
                SERVER_FAILURE,
                Some((
                    reason::NETWORK_ERROR,
                    "the name server sent a damaged answer",
                )),
            ),
        })
    }

    /// Answers queries on a TCP connection from the client.
    pub async fn serve(&self, mut stream: impl AsyncRead + AsyncWrite + Unpin) -> io::Result<()> {
        loop {
            let Ok(length) = timeout(IDLE, stream.read_u16()).await else {
                return Ok(());
            };
            let mut query = vec![0; usize::from(length?)];
            timeout(IDLE, stream.read_exact(&mut query)).await??;
            let Some(answer) = self.answer(&query, Over::Tcp).await else {
                return Ok(());
            };
            stream.write_all(&with_length(&answer)).await?;
        }
    }
}

async fn ask_udp(server: SocketAddr, query: &[u8], question: &Question) -> io::Result<Vec<u8>> {
    let socket = net::udp_to(server)?;
    let (id, message) = with_random_id(query);
    socket.send(&message).await?;
    let mut buffer = vec![0; 65535];
    loop {
        let length = socket.recv(&mut buffer).await?;
        // Ignore anything that does not match. It may be an attempt to forge an answer.
        if let Some(answer) = accept(&buffer[..length], id, query, question) {
            return Ok(answer);
        }
    }
}

async fn ask_tcp(server: SocketAddr, query: &[u8], question: &Question) -> io::Result<Vec<u8>> {
    let mut stream = TcpStream::connect(server).await?;
    let (id, message) = with_random_id(query);
    stream.write_all(&with_length(&message)).await?;
    let mut answer = vec![0; usize::from(stream.read_u16().await?)];
    stream.read_exact(&mut answer).await?;
    accept(&answer, id, query, question)
        .ok_or_else(|| io::Error::other("sent an answer to something else"))
}

/// Replaces the client's ID, which may be easy to guess, on the way to the name server.
fn with_random_id(query: &[u8]) -> (u16, Vec<u8>) {
    let id = getrandom::u32().expect("the system has random numbers") as u16;
    let mut message = query.to_vec();
    message[..2].copy_from_slice(&id.to_be_bytes());
    (id, message)
}

/// Checks that an answer belongs to the query, and gives it the client's ID back.
fn accept(answer: &[u8], id: u16, query: &[u8], question: &Question) -> Option<Vec<u8>> {
    let sent = &query[HEADER..question.end];
    let matches = answer.len() >= question.end
        && answer[..2] == id.to_be_bytes()
        && answer[2] & 0x80 != 0
        && answer[HEADER..question.end].eq_ignore_ascii_case(sent);
    matches.then(|| {
        let mut answer = answer.to_vec();
        answer[..2].copy_from_slice(&query[..2]);
        answer
    })
}

fn with_length(message: &[u8]) -> Vec<u8> {
    let mut framed = Vec::with_capacity(2 + message.len());
    framed.extend_from_slice(&(message.len() as u16).to_be_bytes());
    framed.extend_from_slice(message);
    framed
}

fn number(message: &[u8], at: usize) -> Option<u16> {
    let bytes = message.get(at..at + 2)?;
    Some(u16::from_be_bytes([bytes[0], bytes[1]]))
}

/// Returns where the name at `at` ends.
fn skip_name(message: &[u8], mut at: usize) -> Option<usize> {
    loop {
        match *message.get(at)? {
            0 => return Some(at + 1),
            // A pointer to an earlier name, which always comes last.
            length if length & 0xc0 == 0xc0 => return Some(at + 2),
            length if length & 0xc0 != 0 => return None,
            length => at += 1 + usize::from(length),
        }
    }
}

struct Question {
    /// Only for messages to people.
    name: String,
    /// Where the question ends.
    end: usize,
}

impl Question {
    fn read(query: &[u8]) -> Option<Self> {
        if number(query, 4)? != 1 {
            return None;
        }
        let name_end = skip_name(query, HEADER)?;
        let end = name_end + 4;
        if end > query.len() {
            return None;
        }
        let mut name = String::new();
        let mut at = HEADER;
        while at + 1 < name_end {
            let length = usize::from(query[at]);
            if length & 0xc0 != 0 {
                return None;
            }
            for &byte in query.get(at + 1..at + 1 + length)? {
                name.extend(std::ascii::escape_default(byte).map(char::from));
            }
            name.push('.');
            at += 1 + length;
        }
        name.pop();
        Some(Question { name, end })
    }

    /// The address that a name such as `10.1.168.192.in-addr.arpa` stands for. What is missing
    /// at the front is 0.
    fn reversed_address(&self) -> Option<IpAddr> {
        let name = self.name.to_ascii_lowercase();
        if let Some(labels) = name.strip_suffix(".in-addr.arpa") {
            let mut bytes = [0; 4];
            for (byte, label) in bytes.iter_mut().zip(labels.rsplit('.')) {
                let Ok(value) = label.parse() else { break };
                *byte = value;
            }
            return Some(bytes.into());
        }
        let labels = name.strip_suffix(".ip6.arpa")?;
        let mut address = 0;
        for (index, label) in labels.rsplit('.').take(32).enumerate() {
            let Ok(digit @ 0..16) = u128::from_str_radix(label, 16) else {
                break;
            };
            address |= digit << (124 - 4 * index);
        }
        Some(Ipv6Addr::from_bits(address).into())
    }
}

enum Checked {
    Fine(Vec<u8>),
    Blocked(IpAddr, Blocked),
}

/// Looks for addresses that the client may not reach. Returns `None` for a damaged message.
fn check(mut message: Vec<u8>, policy: &Policy) -> Option<Checked> {
    let mut at = HEADER;
    for _ in 0..number(&message, 4)? {
        at = skip_name(&message, at)? + 4;
    }
    // Answers, name server records and additional records.
    for section in 0..3 {
        let count_at = 6 + section * 2;
        for index in 0..number(&message, count_at)? {
            let start = at;
            let fields = skip_name(&message, at)?;
            let kind = number(&message, fields)?;
            let data = fields + 10;
            at = data + usize::from(number(&message, fields + 8)?);
            let ip = match (kind, message.get(data..at)?) {
                (1, bytes) => <[u8; 4]>::try_from(bytes).ok().map(IpAddr::from),
                (28, bytes) => <[u8; 16]>::try_from(bytes).ok().map(IpAddr::from),
                _ => None,
            };
            let Some(Err(blocked)) = ip.map(|ip| policy.check_answer(ip)) else {
                continue;
            };
            if section < 2 {
                return Some(Checked::Blocked(ip?, blocked));
            }
            // Additional records are only hints. Drop the rest of them and keep the answer.
            message.truncate(start);
            message[count_at..count_at + 2].copy_from_slice(&index.to_be_bytes());
            return Some(Checked::Fine(message));
        }
    }
    Some(Checked::Fine(message))
}

/// Whether the client understands extended errors.
fn has_edns(query: &[u8], question: &Question) -> bool {
    let search = || {
        let mut at = question.end;
        for section in 0..3 {
            for _ in 0..number(query, 6 + section * 2)? {
                let fields = skip_name(query, at)?;
                if number(query, fields)? == 41 {
                    return Some(());
                }
                at = fields + 10 + usize::from(number(query, fields + 8)?);
            }
        }
        None
    };
    search().is_some()
}

/// Builds an answer without records.
fn reply(query: &[u8], code: u8, why: Option<(u16, &str)>) -> Vec<u8> {
    let question = Question::read(query);
    let end = question.as_ref().map_or(HEADER, |q| q.end);
    let mut message = query[..end].to_vec();
    // This is a response. Keep "recursion desired", and set "recursion available".
    message[2] = 0x80 | (query[2] & 0x79);
    message[3] = 0x80 | code;
    message[4..HEADER].fill(0);
    message[5] = question.is_some() as u8;
    if let (Some((reason, text)), Some(question)) = (why, &question)
        && has_edns(query, question)
    {
        let text = &text.as_bytes()[..text.len().min(200)];
        message[11] = 1;
        // An OPT record for the root name, with a UDP size of 1232 and no flags.
        message.extend_from_slice(&[0, 0, 41, 0x04, 0xd0, 0, 0, 0, 0]);
        message.extend_from_slice(&(text.len() as u16 + 6).to_be_bytes());
        // Option 15 is an extended error: a reason code and a text.
        message.extend_from_slice(&[0, 15]);
        message.extend_from_slice(&(text.len() as u16 + 2).to_be_bytes());
        message.extend_from_slice(&reason.to_be_bytes());
        message.extend_from_slice(text);
    }
    message
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name(text: &str) -> Vec<u8> {
        let mut bytes = Vec::new();
        for label in text.split('.').filter(|l| !l.is_empty()) {
            bytes.push(label.len() as u8);
            bytes.extend_from_slice(label.as_bytes());
        }
        bytes.push(0);
        bytes
    }

    fn query(edns: bool) -> Vec<u8> {
        let mut q = vec![0x12, 0x34, 0x01, 0, 0, 1, 0, 0, 0, 0, 0, edns as u8];
        q.extend(name("nas.example"));
        q.extend([0, 1, 0, 1]);
        if edns {
            q.extend([0, 0, 41, 0x10, 0, 0, 0, 0, 0, 0, 0]);
        }
        q
    }

    fn record(kind: u8, data: &[u8]) -> Vec<u8> {
        // The name is a pointer to the question.
        let mut r = vec![0xc0, 12, 0, kind, 0, 1, 0, 0, 0, 60, 0, data.len() as u8];
        r.extend_from_slice(data);
        r
    }

    fn answer(counts: [u8; 3], records: &[Vec<u8>]) -> Vec<u8> {
        let mut a = query(false);
        a[2] = 0x81;
        a[3] = 0x80;
        (a[7], a[9], a[11]) = (counts[0], counts[1], counts[2]);
        a.extend(records.concat());
        a
    }

    #[test]
    fn passes_public_answers_unchanged() {
        let original = answer(
            [2, 0, 1],
            &[
                record(5, &name("other.example")),
                record(1, &[1, 1, 1, 1]),
                record(28, &[0x26, 6, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
            ],
        );
        match check(original.clone(), &Policy::default()) {
            Some(Checked::Fine(checked)) => assert_eq!(checked, original),
            _ => panic!("should pass"),
        }
    }

    #[test]
    fn blocks_a_private_address_among_public_ones() {
        for private in [
            record(1, &[192, 168, 1, 10]),
            record(1, &[127, 0, 0, 1]),
            record(28, &[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 10, 0, 0, 1]),
        ] {
            let message = answer([2, 0, 0], &[record(1, &[1, 1, 1, 1]), private]);
            assert!(matches!(
                check(message.clone(), &Policy::default()),
                Some(Checked::Blocked(..))
            ));
            let open = Policy {
                allow_private: true,
                ..Policy::default()
            };
            assert!(matches!(check(message, &open), Some(Checked::Fine(_))));
        }
    }

    #[test]
    fn drops_private_hints_and_keeps_the_answer() {
        let keep = [record(1, &[1, 1, 1, 1]), record(1, &[8, 8, 8, 8])];
        let message = answer(
            [1, 0, 3],
            &[
                keep.concat(),
                record(1, &[10, 0, 0, 1]),
                record(1, &[9, 9, 9, 9]),
            ],
        );
        match check(message, &Policy::default()) {
            Some(Checked::Fine(checked)) => assert_eq!(checked, answer([1, 0, 1], &keep)),
            _ => panic!("should pass"),
        }
    }

    #[test]
    fn survives_damaged_messages() {
        let message = answer(
            [1, 0, 1],
            &[record(1, &[1, 1, 1, 1]), record(16, b"\x03abc")],
        );
        for at in 0..message.len() {
            assert!(
                check(message[..at].to_vec(), &Policy::default()).is_none(),
                "cut at {at}"
            );
            for value in 0..=255 {
                let mut changed = message.clone();
                changed[at] = value;
                let _ = check(changed.clone(), &Policy::default());
                let _ = Question::read(&changed);
                let _ = reply(&changed, SERVER_FAILURE, Some((23, "x")));
            }
        }
    }

    #[test]
    fn explains_a_block_to_clients_that_can_read_it() {
        let plain = reply(&query(false), NO_ERROR, Some((reason::BLOCKED, "why")));
        assert_eq!(
            plain[..HEADER],
            [0x12, 0x34, 0x81, 0x80, 0, 1, 0, 0, 0, 0, 0, 0]
        );
        assert_eq!(plain.len(), query(false).len());

        let explained = reply(&query(true), NO_ERROR, Some((reason::BLOCKED, "why")));
        assert_eq!(explained[11], 1);
        assert!(explained.ends_with(b"\0\x0f\0\x05\0\x0fwhy"));
    }

    #[test]
    fn finds_the_address_in_a_reverse_lookup() {
        let address = |name: &str| {
            let name = name.into();
            Question { name, end: 0 }.reversed_address()
        };
        let v6 = format!("1.{}8.e.f.ip6.arpa", "0.".repeat(28));
        for (name, ip) in [
            ("10.1.168.192.in-addr.arpa", "192.168.1.10"),
            ("10.1.168.192.IN-ADDR.arpa", "192.168.1.10"),
            ("lb._dns-sd._udp.0.1.168.192.in-addr.arpa", "192.168.1.0"),
            ("10.in-addr.arpa", "10.0.0.0"),
            (&v6, "fe80::1"),
            ("d.f.ip6.arpa", "fd00::"),
        ] {
            assert_eq!(address(name), Some(ip.parse().unwrap()), "{name}");
        }
        assert_eq!(address("10.1.168.192.example"), None);
        assert_eq!(address("in-addr.arpa"), None);
    }

    #[tokio::test]
    async fn keeps_the_names_of_local_devices_to_itself() {
        let mut q = vec![0x12, 0x34, 0x01, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        q.extend(name("10.1.168.192.in-addr.arpa"));
        q.extend([0, 12, 0, 1]);
        // It does not even ask a name server.
        let nobody = "192.0.2.1:53".parse().unwrap();
        let dns = Dns::new(Policy::default(), Some(nobody));
        let answer = dns.answer(&q, Over::Udp).await.unwrap();
        assert_eq!(answer[3] & 0x0f, NO_SUCH_NAME);
    }

    #[test]
    fn only_accepts_the_answer_to_its_own_query() {
        let q = query(false);
        let question = Question::read(&q).unwrap();
        assert_eq!(question.name, "nas.example");
        let mut a = answer([1, 0, 0], &[record(1, &[1, 1, 1, 1])]);
        a[..2].copy_from_slice(&[0xab, 0xcd]);
        let accepted = accept(&a, 0xabcd, &q, &question).unwrap();
        assert_eq!(accepted[..2], [0x12, 0x34]);
        assert!(accept(&a, 0xabce, &q, &question).is_none());
        a[HEADER + 1] = b'x';
        assert!(accept(&a, 0xabcd, &q, &question).is_none());
    }
}
