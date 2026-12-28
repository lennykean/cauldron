//! What SSH says to its agent: which keys there are, and please sign this
//! (draft-miller-ssh-agent). The agent of Cauldron is outside of the container, so programs in there
//! can use a key and never get it.
//!
//! A signature opens a server, so what counts is which one. OpenSSH says that since 8.9: right after
//! the server has shown its key, it passes on the server's signature for this connection. Nobody else
//! can make one, so a program cannot pretend to go somewhere else.

/// More than this is a mistake. OpenSSH has the same limit.
pub const LONGEST: usize = 256 << 10;

const FAILURE: u8 = 5;
const SUCCESS: u8 = 6;
const LIST_KEYS: u8 = 11;
const KEYS: u8 = 12;
const SIGN: u8 = 13;
const SIGNATURE: u8 = 14;
const EXTENSION: u8 = 27;

/// In what a program wants to have signed to sign in (RFC 4252).
const SIGN_IN: u8 = 50;

#[derive(Debug, PartialEq)]
pub enum Request<'a> {
    ListKeys,
    /// Public keys are as in `id_ed25519.pub`, without the base64.
    Sign {
        key: &'a [u8],
        data: &'a [u8],
        flags: u32,
    },
    /// The program is connected to the server with this key. `signature` is the server's, for
    /// `session`.
    Bind {
        server_key: &'a [u8],
        session: &'a [u8],
        signature: &'a [u8],
        /// The programs of this server can use the agent from now on, and not the one here.
        is_forwarded: bool,
    },
    /// Adding keys, for example.
    Other,
}

/// What a signature is for.
#[derive(Debug, PartialEq)]
pub enum Purpose<'a> {
    SignIn {
        session: &'a [u8],
        account: String,
        key: &'a [u8],
        /// Newer servers want to see their own key in the signature, and refuse any other.
        server_key: Option<&'a [u8]>,
    },
    /// A commit or a tag of Git.
    Git,
}

/// Nothing if it is damaged.
pub fn read(message: &[u8]) -> Option<Request<'_>> {
    let (kind, rest) = message.split_first()?;
    let mut rest = Reader(rest);
    Some(match *kind {
        LIST_KEYS => Request::ListKeys,
        SIGN => Request::Sign { key: rest.bytes()?, data: rest.bytes()?, flags: rest.number()? },
        EXTENSION if rest.bytes()? == b"session-bind@openssh.com" => Request::Bind {
            server_key: rest.bytes()?,
            session: rest.bytes()?,
            signature: rest.bytes()?,
            is_forwarded: rest.byte()? != 0,
        },
        _ => Request::Other,
    })
}

/// Nothing if it is something else. Nobody may get a signature for anything that Cauldron cannot
/// describe.
pub fn purpose(data: &[u8]) -> Option<Purpose<'_>> {
    if let Some(rest) = data.strip_prefix(b"SSHSIG") {
        return (Reader(rest).bytes()? == b"git").then_some(Purpose::Git);
    }
    let mut rest = Reader(data);
    let session = rest.bytes()?;
    if rest.byte()? != SIGN_IN {
        return None;
    }
    let account = String::from_utf8(rest.bytes()?.to_vec()).ok()?;
    if rest.bytes()? != b"ssh-connection" {
        return None;
    }
    let method = rest.bytes()?;
    if rest.byte()? != 1 {
        return None;
    }
    let (_, key) = (rest.bytes()?, rest.bytes()?);
    let server_key = match method {
        b"publickey" => None,
        b"publickey-hostbound-v00@openssh.com" => Some(rest.bytes()?),
        _ => return None,
    };
    rest.0.is_empty().then_some(Purpose::SignIn { session, account, key, server_key })
}

/// What a public key says about itself: `ssh-ed25519`.
pub fn kind_of(key: &[u8]) -> Option<String> {
    String::from_utf8(Reader(key).bytes()?.to_vec()).ok()
}

/// The keys, each with its name.
pub fn keys(keys: &[(Vec<u8>, String)]) -> Vec<u8> {
    let mut message = vec![KEYS];
    message.extend((keys.len() as u32).to_be_bytes());
    for (key, name) in keys {
        message.extend(text(key));
        message.extend(text(name.as_bytes()));
    }
    message
}

pub fn signature(signature: &[u8]) -> Vec<u8> {
    [vec![SIGNATURE], text(signature)].concat()
}

pub fn done(is_done: bool) -> Vec<u8> {
    vec![if is_done { SUCCESS } else { FAILURE }]
}

/// With its length in front, as SSH writes everything.
pub fn text(bytes: &[u8]) -> Vec<u8> {
    [&(bytes.len() as u32).to_be_bytes(), bytes].concat()
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn take(&mut self, length: usize) -> Option<&'a [u8]> {
        let (part, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        Some(part)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1).map(|part| part[0])
    }

    fn number(&mut self) -> Option<u32> {
        Some(u32::from_be_bytes(self.take(4)?.try_into().ok()?))
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let length = self.number()?;
        self.take(length as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign_in(method: &str, more: &[u8]) -> Vec<u8> {
        let end = [text(method.as_bytes()), vec![1], text(b"ssh-ed25519"), text(b"key")].concat();
        let start = [text(b"session"), vec![50], text(b"git"), text(b"ssh-connection")].concat();
        [start, end, more.to_vec()].concat()
    }

    #[test]
    fn reads_what_ssh_asks() {
        assert_eq!(read(&[11]), Some(Request::ListKeys));
        let sign = [vec![13], text(b"key"), text(b"data"), vec![0, 0, 0, 4]].concat();
        assert_eq!(read(&sign), Some(Request::Sign { key: b"key", data: b"data", flags: 4 }));
        let name = text(b"session-bind@openssh.com");
        let bind = [vec![27], name, text(b"k"), text(b"s"), text(b"sig"), vec![1]].concat();
        let bound = Request::Bind {
            server_key: b"k",
            session: b"s",
            signature: b"sig",
            is_forwarded: true,
        };
        assert_eq!(read(&bind), Some(bound));
        assert_eq!(read(&[17, 1, 2]), Some(Request::Other));
        for end in 0..sign.len() {
            assert_eq!(read(&sign[..end]), None, "{end}");
        }
        assert_eq!(read(&[13, 255, 255, 255, 255, 0]), None);
    }

    #[test]
    fn only_signs_what_it_understands() {
        let old = Purpose::SignIn {
            session: b"session",
            account: "git".into(),
            key: b"key",
            server_key: None,
        };
        assert_eq!(purpose(&sign_in("publickey", b"")), Some(old));
        let more = text(b"server");
        let data = sign_in("publickey-hostbound-v00@openssh.com", &more);
        let Some(Purpose::SignIn { server_key, .. }) = purpose(&data) else { panic!() };
        assert_eq!(server_key, Some(&b"server"[..]));

        assert_eq!(purpose(&[b"SSHSIG".to_vec(), text(b"git")].concat()), Some(Purpose::Git));
        assert_eq!(purpose(&[b"SSHSIG".to_vec(), text(b"file")].concat()), None);
        for wrong in [&b""[..], b"hello", &sign_in("publickey", b"x"), &sign_in("password", b"")] {
            assert_eq!(purpose(wrong), None);
        }
    }

    #[test]
    fn answers() {
        assert_eq!(keys(&[]), [12, 0, 0, 0, 0]);
        let one = keys(&[(b"k".to_vec(), "n".into())]);
        assert_eq!(one, [12, 0, 0, 0, 1, 0, 0, 0, 1, b'k', 0, 0, 0, 1, b'n']);
        assert_eq!(signature(b"s"), [14, 0, 0, 0, 1, b's']);
        assert_eq!((done(true), done(false)), (vec![6], vec![5]));
    }
}
