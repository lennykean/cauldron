//! Unix sockets: their names, connecting to them, and sending single messages.

use super::Destination;
use super::address::Endpoint;
use super::link::{ANYTHING, READING, Rules, Side, Stage, WRITING};
use super::options::PASS_CREDENTIALS;
use super::packet::{About, Credentials, Packet};
use super::shared::{List, Shared};
use super::socket::{Phase, Socket, Style, wait_at};
use crate::abi::*;
use crate::file_system::{self, Kind, New};
use crate::paths::{self, Found, LastLink, Location};
use crate::process::Process;
use crate::sync::Lock;
use crate::{Error, Result, host};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

/// The longest path or name, as in Linux's `sockaddr_un`.
pub const MAX_NAME: usize = 108;

/// How many messages can wait for a socket that is not connected to the sender:
/// `net.unix.max_dgram_qlen`. Linux allows one more than that.
const MAX_WAITING: usize = 10;

/// What Linux needs of the sender's buffer besides the data.
const RESERVED: usize = 32;

/// How a program names a socket: with a path, or with a zero byte and anything
/// behind it. Such an abstract name has no file.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Address {
    text: [u8; MAX_NAME],
    len: usize,
}

impl Address {
    /// `text` is what a program passes. A path ends at the first zero byte.
    pub fn new(text: &[u8]) -> Result<Self> {
        let len = match text.first() {
            None => return Err(Error(EINVAL)),
            Some(0) => text.len(),
            Some(_) => text.iter().position(|&byte| byte == 0).unwrap_or(text.len()),
        };
        let mut address = Self { text: [0; MAX_NAME], len };
        address.text.get_mut(..len).ok_or(Error(EINVAL))?.copy_from_slice(&text[..len]);
        Ok(address)
    }

    pub fn is_path(&self) -> bool {
        self.text[0] != 0
    }

    pub fn text(&self) -> &[u8] {
        &self.text[..self.len]
    }
}

/// The name of a socket, which others share: the connections that it accepts, and
/// the messages that it sends.
#[repr(C)]
pub struct Name {
    pub address: Address,
    /// The file, for a path. As long as this uses it, no other file can get its
    /// number.
    file: Option<Location>,
}

impl Name {
    fn is_same_file(&self, other: &Location) -> bool {
        // Containers that share a volume have it mounted in different places.
        let is_same = |file: &Location| file.node == other.node && file.device() == other.device();
        self.file.as_ref().is_some_and(is_same)
    }

    /// The number of the file, for `/proc/net/unix`.
    pub fn node(&self) -> Option<u64> {
        self.file.as_ref().map(|file| file.node)
    }
}

/// Which socket has which name.
#[repr(transparent)]
pub struct Names(Lock<List<Entry>>);

#[repr(C)]
struct Entry {
    name: Shared<Name>,
    /// It removes this when it is closed.
    socket: *const Socket,
}

impl Entry {
    fn is_for(&self, style: Style) -> bool {
        unsafe { &*self.socket }.style == style
    }
}

/// Those with paths. Containers can share a volume, so this is for all of them.
static PATHS: Names = Names::NONE;

impl Names {
    #[allow(clippy::declare_interior_mutable_const)] // Every use is a new one.
    pub const NONE: Self = Self(Lock::new(List::EMPTY));

    fn find(&self, matches: impl Fn(&Entry) -> bool) -> Option<Shared<Socket>> {
        let entries = self.0.lock();
        let entry = entries.iter().find(|entry| matches(entry))?;
        unsafe { Shared::try_again(&*entry.socket) }
    }

    /// Fails if another socket of this type has the same abstract name.
    fn add(&self, name: &Shared<Name>, socket: &Socket) -> Result<()> {
        let mut entries = self.0.lock();
        let is_same =
            |entry: &Entry| entry.is_for(socket.style) && entry.name.address.text() == name.address.text();
        if !name.address.is_path() && entries.iter().any(is_same) {
            return Err(Error(EADDRINUSE));
        }
        entries.push(Entry { name: name.clone(), socket })
    }

    /// Nobody finds the socket by this name any more. Connections that it has accepted have
    /// the same name, but no entry.
    fn remove(&self, socket: &Socket, name: &Name) {
        let is_it = |entry: &Entry| core::ptr::eq(entry.socket, socket) && entry.name.is(name);
        let removed = self.0.lock().take_where(is_it);
        // Not while this is locked, because it can release a file.
        drop(removed);
    }
}

fn names_of(socket: &Socket, address: &Address) -> &'static Names {
    if address.is_path() { &PATHS } else { &socket.stack.names }
}

/// Finds the socket that a program wants to reach.
fn find(from: &Socket, who: &Process, address: &Address) -> Result<Shared<Socket>> {
    let found = if address.is_path() {
        let path = address.text();
        let file = paths::find(who, &*who.start_of(AT_FDCWD, path)?, path)?;
        who.may(&file, W_OK)?;
        PATHS.find(|entry| entry.name.is_same_file(&file))
    } else {
        // Each type of socket has abstract names of its own.
        let is_it = |entry: &Entry| entry.is_for(from.style) && entry.name.address.text() == address.text();
        from.stack.names.find(is_it)
    };
    let found = found.ok_or(Error(ECONNREFUSED))?;
    if found.style == from.style { Ok(found) } else { Err(Error(EPROTOTYPE)) }
}

// --- Names --------------------------------------------------------------------------

/// Finds the place for the file of a socket. Nobody may have the path yet.
fn find_place(who: &Process, path: &[u8]) -> Result<Found> {
    let found = paths::walk(who, &*who.start_of(AT_FDCWD, path)?, path, LastLink::Name)?;
    if found.file.is_some() {
        return Err(Error(EADDRINUSE));
    }
    if found.wants_directory {
        return Err(Error(ENOENT));
    }
    who.may_change(&found.directory)?;
    Ok(found)
}

fn create_file(who: &Process, found: &Found) -> Result<Location> {
    let directory = &found.directory;
    let owner = who.owner(directory, 0o777, false)?;
    let now = host::now(CLOCK_REALTIME);
    let node = directory.create(directory.node, found.name(), New::Socket, owner, now)?;
    Ok(directory.sibling(node, Kind::Socket))
}

pub fn bind(socket: &Socket, who: &Process, address: &Address) -> Result<()> {
    // Linux looks at the path before it looks at the socket.
    let place = if address.is_path() { Some(find_place(who, address.text())?) } else { None };
    if socket.state.lock().name.is_some() {
        return Err(Error(EINVAL));
    }
    let file = place.map(|place| create_file(who, &place)).transpose()?;
    set_name(socket, Name { address: *address, file })
}

/// Gives the socket a name whose file exists.
pub fn set_name(socket: &Socket, name: Name) -> Result<()> {
    let name = Shared::new(name)?;
    names_of(socket, &name.address).add(&name, socket)?;
    let mut state = socket.state.lock();
    if state.name.is_some() {
        // Another thread was faster. Its name stays.
        drop(state);
        names_of(socket, &name.address).remove(socket, &name);
        return Err(Error(EINVAL));
    }
    state.name = Some(name);
    Ok(())
}

/// For the host: a name for a file that it has created.
pub fn name_of_file(path: &[u8], file: Location) -> Result<Name> {
    // A longer path only matters for `getsockname`.
    Ok(Name { address: Address::new(&path[..path.len().min(MAX_NAME)])?, file: Some(file) })
}

/// Gives the socket an abstract name of five digits that nobody has.
pub fn bind_to_any(socket: &Socket) -> Result<()> {
    static LAST: AtomicU32 = AtomicU32::new(0);
    if socket.state.lock().name.is_some() {
        return Ok(());
    }
    loop {
        let number = LAST.fetch_add(1, SeqCst) + 1;
        let mut text = [0; 6];
        for (index, digit) in text[1..].iter_mut().enumerate() {
            *digit = b"0123456789abcdef"[(number >> (16 - 4 * index) & 0xf) as usize];
        }
        match set_name(socket, Name { address: Address::new(&text)?, file: None }) {
            Err(Error(EADDRINUSE)) => {}
            result => return result,
        }
    }
}

// --- Connections --------------------------------------------------------------------

fn rules(style: Style) -> Rules {
    if style == Style::Records { Rules::UnixRecords } else { Rules::UnixStream }
}

pub fn listen(socket: &Socket, backlog: i32, listener: Credentials) -> Result<()> {
    if socket.style == Style::Datagram {
        return Err(Error(EOPNOTSUPP));
    }
    socket.start_listening(backlog, |state| {
        state.peer_credentials = listener;
        if state.name.is_some() { Ok(()) } else { Err(Error(EINVAL)) }
    })
}

/// What connects two programs or a program and the host: finding the socket was
/// the caller's part.
pub fn connect_to(
    socket: &Shared<Socket>,
    listener: &Shared<Socket>,
    credentials: Credentials,
    can_wait: bool,
) -> Result<()> {
    loop {
        wait_at(&listener.room, POLLOUT, can_wait, socket.options.timeout(true), || {
            match &listener.state.lock().phase {
                Phase::Listening(own) if own.shut & READING == 0 => {
                    Ok((own.ready.len() <= own.backlog).then_some(()))
                }
                _ => Err(Error(ECONNREFUSED)),
            }
        })?;
        let other = listener.create_other()?;
        let names = [Endpoint::NONE4; 2];
        let (name, listening_as) = {
            let state = listener.state.lock();
            (state.name.clone(), state.peer_credentials)
        };
        other.state.lock().name = name;
        let side = Socket::connect_to(socket, &other, rules(socket.style), Stage::Connecting, names)?;
        other.state.lock().peer_credentials = credentials;
        socket.state.lock().peer_credentials = listening_as;
        match listener.admit(&other, &side, false) {
            Ok(()) => return socket.finish_connecting(false, true),
            Err(error) => {
                // Somebody else took the last place, or it does not listen any more.
                socket.forget_connection();
                other.finish(true);
                if error != Error(EAGAIN) {
                    return Err(error);
                }
            }
        }
    }
}

pub fn connect(
    socket: &Shared<Socket>,
    who: &Process,
    address: &Address,
    credentials: Credentials,
    can_wait: bool,
) -> Result<()> {
    if socket.options.has(PASS_CREDENTIALS) {
        bind_to_any(socket)?;
    }
    let found = find(socket, who, address)?;
    if socket.style == Style::Datagram {
        if !may_send(socket, &found) {
            return Err(Error(EPERM));
        }
        set_peer(socket, Some(found));
        return Ok(());
    }
    if !found.is_listening() {
        return Err(Error(ECONNREFUSED));
    }
    match socket.state.lock().phase {
        Phase::Idle => {}
        Phase::Connected { .. } => return Err(Error(EISCONN)),
        Phase::Listening(_) => return Err(Error(EINVAL)),
    }
    connect_to(socket, &found, credentials, can_wait)
}

/// Connects two new sockets to each other, for `socketpair`.
pub fn pair(first: &Shared<Socket>, second: &Shared<Socket>, credentials: Credentials) -> Result<()> {
    if first.style == Style::Datagram {
        first.state.lock().peer = Some(second.clone());
        second.state.lock().peer = Some(first.clone());
    } else {
        let names = [Endpoint::NONE4; 2];
        Socket::connect_to(first, second, rules(first.style), Stage::Open, names)?;
        first.finish_connecting(false, true)?;
    }
    first.state.lock().peer_credentials = credentials;
    second.state.lock().peer_credentials = credentials;
    Ok(())
}

// --- Single messages ------------------------------------------------------------------

/// Is the socket connected to this one?
pub fn is_peer(socket: &Socket, other: &Socket) -> bool {
    socket.state.lock().peer.as_ref().is_some_and(|peer| peer.is(other))
}

/// A connected socket only takes messages from the one that it is connected to.
fn may_send(from: &Socket, to: &Socket) -> bool {
    match &to.state.lock().peer {
        None => true,
        Some(peer) => peer.is(from),
    }
}

pub fn set_peer(socket: &Socket, peer: Option<Shared<Socket>>) {
    let is_same = |old: &Shared<Socket>| peer.as_ref().is_some_and(|peer| peer.is(old));
    let mut state = socket.state.lock();
    if state.peer.as_ref().is_some_and(is_same) {
        return;
    }
    let old = core::mem::replace(&mut state.peer, peer);
    drop(state);
    let Some(old) = old else { return };
    forget_sender(&old, socket);
    // What the old one has sent is not for this connection.
    let (unread, senders) = {
        let mut inbox = socket.inbox.lock();
        (inbox.queue.take(), inbox.senders.take())
    };
    if unread.packets() > 0 && is_peer(&old, socket) {
        old.fail(ECONNRESET);
    }
    // There is room again, but maybe not for everybody.
    socket.room.notify(ANYTHING);
    senders.iter().for_each(|sender| sender.tell(POLLOUT));
}

fn forget_sender(receiver: &Socket, sender: &Socket) {
    let removed = receiver.inbox.lock().senders.take_where(|other| other.is(sender));
    drop(removed);
}

/// How much waits at the other end of a pair, as Linux counts it.
pub fn unread_by_peer(socket: &Socket) -> usize {
    let peer = socket.state.lock().peer.clone();
    peer.filter(|peer| is_peer(peer, socket)).map_or(0, |peer| peer.inbox.lock().queue.weight())
}

/// Fails if the socket itself cannot send single messages, or if something went wrong since
/// its last call.
fn check_sending(socket: &Socket) -> Result<()> {
    let mut inbox = socket.inbox.lock();
    inbox.take_error()?;
    if inbox.shut & WRITING != 0 { Err(Error(EPIPE)) } else { Ok(()) }
}

/// Is there room for one more message? If not, `sender` hears when there is.
fn has_room(sender: &Socket, receiver: &Socket) -> Result<bool> {
    let is_mutual = is_peer(receiver, sender);
    let mut inbox = receiver.inbox.lock();
    let is_full = if is_mutual {
        inbox.queue.weight() >= sender.send_buffer()
    } else {
        inbox.queue.packets() > MAX_WAITING
    };
    if is_full && !inbox.is_closed && !inbox.senders.iter().any(|other| other.is(sender)) {
        inbox.senders.push(unsafe { Shared::again(sender) })?;
    }
    Ok(!is_full || inbox.is_closed)
}

/// For `poll`: would the usual receiver take a message now?
pub fn can_send(socket: &Socket) -> bool {
    let peer = socket.state.lock().peer.clone();
    peer.is_none_or(|peer| has_room(socket, &peer).unwrap_or(true))
}

/// Sends with whatever kind of socket this is.
pub fn send(
    socket: &Socket,
    who: &Process,
    from: &mut dyn file_system::Input,
    to: &Destination,
    mut about: About,
    can_wait: bool,
) -> Result<()> {
    if socket.style != Style::Datagram {
        if socket.style == Style::Stream && matches!(to, Destination::Unix(_)) {
            return Err(Error(if socket.side().is_some() { EISCONN } else { EOPNOTSUPP }));
        }
        let peer = socket.side().map(|side| side.peer().clone());
        add_credentials(socket, peer.as_deref(), who, &mut about);
        let is_special = about.credentials.is_some() || about.files.count() > 0;
        let is_urgent = core::mem::take(&mut about.is_urgent);
        return match socket.style {
            Style::Records => socket.send_record(from, about, can_wait),
            _ => socket.send_stream(from, is_special.then_some(about), is_urgent, can_wait),
        };
    }
    if from.left() + RESERVED > socket.send_buffer() {
        return Err(Error(EMSGSIZE));
    }
    check_sending(socket)?;
    let connected = socket.state.lock().peer.clone();
    let is_connected = matches!(to, Destination::Usual);
    let receiver = match to {
        Destination::Usual => connected.ok_or(Error(ENOTCONN))?,
        Destination::Unix(address) => find(socket, who, address)?,
        Destination::Ip(_) => return Err(Error(EINVAL)),
    };
    add_credentials(socket, Some(&receiver), who, &mut about);
    about.sender = socket.state.lock().name.clone();
    let packet = Packet::with(from, about)?;
    wait_at(&receiver.room, POLLOUT, can_wait, socket.options.timeout(true), || {
        // All of this can change while the thread waits.
        check_sending(socket)?;
        if !may_send(socket, &receiver) {
            return Err(Error(EPERM));
        }
        // A receiver that is shut down may never make room.
        let is_shut = receiver.inbox.lock().shut & READING != 0;
        Ok((is_shut || has_room(socket, &receiver)?).then_some(()))
    })?;
    let mut inbox = receiver.inbox.lock();
    if inbox.is_closed || inbox.shut & READING != 0 {
        let is_closed = inbox.is_closed;
        drop(inbox);
        if is_closed && is_connected {
            socket.state.lock().peer = None;
        }
        return Err(Error(if is_closed { ECONNREFUSED } else { EPIPE }));
    }
    inbox.queue.push(packet);
    drop(inbox);
    receiver.tell(POLLIN);
    Ok(())
}

/// Says who has sent this, if one of the two sides wants to know. A program can
/// also pass that itself.
fn add_credentials(socket: &Socket, receiver: Option<&Socket>, who: &Process, about: &mut About) {
    let wants = |socket: &Socket| socket.options.has(PASS_CREDENTIALS);
    if about.credentials.is_none() && (wants(socket) || receiver.is_some_and(wants)) {
        about.credentials = Some(credentials_of(who));
    }
}

/// Who a process is, as the other side sees it.
pub fn credentials_of(who: &Process) -> Credentials {
    let user = who.user.get();
    Credentials { pid: who.pid.get(), uid: user.uid, gid: user.gid }
}

/// The socket is closed.
pub fn finish(socket: &Socket, peer: Option<Shared<Socket>>, name: Option<Shared<Name>>) {
    if let Some(name) = name {
        names_of(socket, &name.address).remove(socket, &name);
    }
    if let Some(peer) = peer {
        forget_sender(&peer, socket);
        // One that is connected here learns it from its next message, but wakes up
        // now if it waits for room.
        peer.tell(POLLOUT);
    }
}

/// The address of the other side, for `getpeername`.
pub fn peer_name(socket: &Socket) -> Result<Option<Shared<Name>>> {
    let peer = match socket.side() {
        Some(Side { link, index }) => Some(link.sockets[1 - index].clone()),
        None => socket.state.lock().peer.clone(),
    };
    let peer = peer.ok_or(Error(ENOTCONN))?;
    let name = peer.state.lock().name.clone();
    Ok(name)
}
