use super::client::{ENTRY_HEADER, LIST, SlotData, free};
use super::*;
use crate::extents::BLOCK;
use crate::lock::Lock;
use crate::store::Store;
use crate::stored::{State, StoredFiles};
use alloc::collections::BTreeMap;
use alloc::vec::Vec;
use wci_file_system::{
    Changes, Event, FileSystem, Kind, NAME_MAX, New, Node, Owner, Position, Time,
};

/// How often to look for new requests before going to sleep.
const SPINS: u32 = 200;

/// If something has changed, everything is made safe on disk this often.
const SYNC_EVERY: u64 = 5000;

/// The worker's side of a volume. It owns the files, and answers the requests of all containers.
pub struct VolumeServer<S, L, M> {
    files: StoredFiles<S, L>,
    memory: M,
}

/// What the worker knows about its clients.
#[derive(Default)]
struct Clients {
    /// How often each container uses each file. If a container is killed, its uses have to end.
    uses: BTreeMap<(u32, Node), u32>,
    /// What each container watches.
    watches: Vec<(u32, Node, u32)>,
}

/// Puts an event into the ring of the container that asked for it. The files call this for every
/// event, so the listener that they were opened with has to pass it on.
pub fn deliver(memory: &impl SharedMemory, event: &Event) {
    let ring = ring(event.watch >> WATCH_BITS);
    let (written, read) = (memory.load(ring + RING_WRITTEN), memory.load(ring + RING_READ));
    if written.wrapping_sub(read) >= EVENTS {
        memory.store(ring + RING_LOST, 1);
        return;
    }
    let place = ring + RING_HEADER + written % EVENTS * EVENT;
    let watch = event.watch & ((1 << WATCH_BITS) - 1);
    let header = [
        event.what as u32,
        watch,
        event.cookie,
        event.is_directory.into(),
        event.name.len() as u32,
    ];
    for (index, word) in header.into_iter().enumerate() {
        memory.store(place + index as u32, word);
    }
    memory.write((place + EVENT_HEADER) * 4, event.name);
    memory.store(ring + RING_WRITTEN, written.wrapping_add(1));
    memory.wake(ring + RING_WRITTEN);
}

impl<S, L, M> VolumeServer<S, L, M>
where
    S: Store + Send + Sync,
    L: Lock<State<S>> + Sync,
    M: SharedMemory + Sync,
{
    /// The files should have been opened with `write_later`, and with a listener that calls
    /// [`deliver`].
    pub fn new(files: StoredFiles<S, L>, memory: M) -> Self {
        VolumeServer { files, memory }
    }

    pub fn files(&self) -> &StoredFiles<S, L> {
        &self.files
    }

    /// Answers requests until a client tells the worker to stop.
    pub fn run(&self) -> Result<()> {
        let memory = &self.memory;
        let mut clients = Clients::default();
        let mut last_sync = memory.milliseconds();
        let mut has_changes = false;
        loop {
            let bell = memory.load(BELL);
            let (any, stop) = self.answer_all(&mut clients);
            if stop {
                let result = self.files.sync_all();
                worker_has_stopped(memory);
                return result;
            }
            has_changes |= any;
            let since = memory.milliseconds() - last_sync;
            if has_changes && since >= SYNC_EVERY {
                // If this fails, there is nobody to tell. Whoever needs to know calls `sync`.
                let _ = self.files.sync_all();
                (has_changes, last_sync) = (false, memory.milliseconds());
            }
            if any || (0..SPINS).any(|_| memory.load(BELL) != bell) {
                continue;
            }
            // Nothing to do at the moment, so this is a good time to write the journal.
            let _ = self.files.write_out();
            let wait = has_changes.then(|| SYNC_EVERY.saturating_sub(since) as u32);
            memory.sleep(BELL, bell, wait);
        }
    }

    /// Answers all requests that are there. Returns whether there were any, and whether to stop.
    fn answer_all(&self, clients: &mut Clients) -> (bool, bool) {
        let memory = &self.memory;
        let (mut any, mut stop) = (false, false);
        let mut syncs = Vec::new();
        for word in 0..SLOTS / 32 {
            let mut new = memory.swap(NEW + word, 0);
            any |= new != 0;
            while new != 0 {
                let index = word * 32 + new.trailing_zeros();
                new &= new - 1;
                // The container may have been disconnected in the meantime.
                if memory.load(slot(index) + SLOT_STATE) & 0xff != SENT {
                    continue;
                }
                match Operation::of(memory.load(slot(index) + SLOT_OPERATION)) {
                    // Flushing takes long. One flush is enough for everybody who asked.
                    Some(Operation::Sync) => syncs.push(index),
                    Some(Operation::Stop) => {
                        stop = true;
                        self.answer(index, Ok(()));
                    }
                    Some(operation) => self.carry_out(index, operation, clients),
                    None => self.answer(index, Err(Error::INVALID)),
                }
            }
        }
        if !syncs.is_empty() {
            let result = self.files.sync(self.files.root());
            syncs.into_iter().for_each(|index| self.answer(index, result));
        }
        (any, stop)
    }

    fn answer(&self, index: u32, result: Result<()>) {
        let slot = slot(index);
        let error = result.map_or_else(|error| error.0 as u32, |()| 0);
        self.memory.store(slot + SLOT_ERROR, error);
        self.memory.store(slot + SLOT_STATE, state(ANSWERED, self.client(index)));
        self.memory.wake(slot + SLOT_STATE);
    }

    /// Which container has taken a slot.
    fn client(&self, index: u32) -> u32 {
        (self.memory.load(slot(index) + SLOT_STATE) >> 8) % CLIENTS
    }

    fn carry_out(&self, index: u32, operation: Operation, clients: &mut Clients) {
        let client = self.client(index);
        let arguments = numbers(&self.memory, slot(index));
        if let Operation::Release | Operation::Retain = operation {
            // Nobody waits for an answer.
            match operation {
                Operation::Release => self.end_use(clients, client, arguments[0]),
                _ => self.use_again(clients, client, arguments[0]),
            }
            free(&self.memory, index);
            return;
        }
        let result = self.perform(index, client, operation, arguments, clients);
        self.answer(
            index,
            result.map(|numbers| {
                set_numbers(&self.memory, slot(index), &numbers);
            }),
        );
    }

    /// Reads a name from a request.
    fn name<'a>(&self, index: u32, offset: u64, len: u64, to: &'a mut [u8]) -> Result<&'a [u8]> {
        let to = to.get_mut(..len as usize).ok_or(Error::NAME_TOO_LONG)?;
        if offset + len > DATA.into() {
            return Err(Error::INVALID);
        }
        self.memory.read(data(index) + offset as u32, to);
        Ok(to)
    }

    fn begin_use(&self, clients: &mut Clients, client: u32, node: Node) {
        if node != self.files.root() {
            *clients.uses.entry((client, node)).or_insert(0) += 1;
        }
    }

    fn use_again(&self, clients: &mut Clients, client: u32, node: Node) {
        if let Some(uses) = clients.uses.get_mut(&(client, node)) {
            *uses += 1;
            self.files.retain(node);
        }
    }

    fn end_use(&self, clients: &mut Clients, client: u32, node: Node) {
        // Only what this container has really used.
        if let Some(uses) = clients.uses.get_mut(&(client, node)) {
            *uses -= 1;
            if *uses == 0 {
                clients.uses.remove(&(client, node));
            }
            self.files.release(node);
        }
    }

    fn disconnect(&self, clients: &mut Clients, client: u32, request: u32) {
        let used = clients.uses.extract_if((client, 0)..=(client, Node::MAX), |_, _| true);
        for ((_, node), uses) in used.collect::<Vec<_>>() {
            (0..uses).for_each(|_| self.files.release(node));
        }
        clients.watches.retain(|&(other, node, watch)| {
            if other == client {
                self.files.stop_watching(node, watch);
            }
            other != client
        });
        // Its threads are gone, so nobody else will free their slots. The one that this request came
        // in can also belong to the container.
        for index in (0..SLOTS).filter(|&index| index != request) {
            let is_taken = self.memory.load(slot(index) + SLOT_STATE) != FREE;
            if is_taken && self.client(index) == client {
                free(&self.memory, index);
            }
        }
        let ring = ring(client);
        for word in [RING_WRITTEN, RING_READ, RING_LOST] {
            self.memory.store(ring + word, 0);
        }
        self.memory.store(CLIENT_TABLE + client, 0);
    }

    fn perform(
        &self,
        index: u32,
        client: u32,
        operation: Operation,
        a: Numbers,
        clients: &mut Clients,
    ) -> Result<Numbers> {
        let files = &self.files;
        let mut answer = [0; NUMBERS];
        let mut buffer = [0; NAME_MAX];
        let slot_data = |len: u64| {
            let len = len.min(DATA.into()) as usize;
            SlotData { memory: &self.memory, address: data(index), len }
        };
        match operation {
            Operation::Lookup => {
                let name = self.name(index, 0, a[1], &mut buffer)?;
                let (node, kind) = files.lookup(a[0], name)?;
                self.begin_use(clients, client, node);
                (answer[0], answer[1]) = (node, kind as u64);
            }
            Operation::Attributes => {
                let a = files.attributes(a[0])?;
                answer = [
                    u64::from(a.kind as u32 | a.permissions),
                    u64::from(a.owner) | u64::from(a.group) << 32,
                    a.links.into(),
                    a.size,
                    a.blocks,
                    a.device,
                    a.read as u64,
                    a.modified as u64,
                    a.changed as u64,
                    a.created as u64,
                ];
            }
            Operation::Read => {
                let mut to = slot_data(a[2]);
                let room = to.len;
                files.read(a[0], a[1], &mut to)?;
                answer[0] = (room - to.len) as u64;
            }
            Operation::List => {
                let after = self.name(index, 0, a[1], &mut buffer)?;
                let mut entries = [0; LIST];
                let mut len = 0;
                let mut is_complete = true;
                files.list(a[0], after, &mut |entry| {
                    let end = len + ENTRY_HEADER + entry.name.len();
                    let Some(place) = entries.get_mut(len..end) else {
                        is_complete = false;
                        return false;
                    };
                    place[..8].copy_from_slice(&entry.node.to_le_bytes());
                    place[8..12].copy_from_slice(&(entry.kind as u32).to_le_bytes());
                    place[12] = entry.name.len() as u8;
                    place[ENTRY_HEADER..].copy_from_slice(entry.name);
                    len = end;
                    true
                })?;
                self.memory.write(data(index), &entries[..len]);
                (answer[0], answer[1]) = (len as u64, is_complete.into());
            }
            Operation::ReadLink => {
                let mut target = [0; BLOCK as usize];
                let len = files.read_link(a[0], &mut target)?;
                self.memory.write(data(index), &target[..len.min(target.len())]);
                answer[0] = len as u64;
            }
            Operation::SetAttributes => {
                let field = |index: usize| (a[1] >> index & 1 == 1).then_some(a[2 + index]);
                let small = |index| field(index).map(|field| field as u32);
                let time = |index| field(index).map(|field| field as Time);
                let changes = Changes {
                    permissions: small(0),
                    owner: small(1),
                    group: small(2),
                    size: field(3),
                    read: time(4),
                    modified: time(5),
                    changed: time(6),
                };
                files.set_attributes(a[0], &changes)?;
            }
            Operation::Write => {
                let position = if a[1] == END { Position::End } else { Position::At(a[1]) };
                let mut from = slot_data(a[2]);
                let len = from.len as u64;
                let written = files.write(a[0], position, &mut from, a[4] as Time)?;
                (answer[0], answer[1]) = (written.start, written.end);
                if a[3] > 0 && written.end - written.start == len {
                    // The rest comes in further requests. Until then, it reads as zeros.
                    let size = written.end.checked_add(a[3]).ok_or(Error::TOO_LARGE)?;
                    let changes = Changes { size: Some(size), ..Changes::default() };
                    files.set_attributes(a[0], &changes)?;
                }
            }
            Operation::Create => {
                let (name_len, target_len) = (a[1] & 0xffff_ffff, a[1] >> 32);
                let name = self.name(index, 0, name_len, &mut buffer)?;
                let mut target = alloc::vec![0; target_len.min(DATA.into()) as usize];
                let target = self.name(index, name_len, target_len, &mut target)?;
                let new = match Kind::of(a[2] as u32).ok_or(Error::INVALID)? {
                    Kind::File => New::File,
                    Kind::Directory => New::Directory,
                    Kind::Symlink => New::Symlink(target),
                    Kind::Pipe => New::Pipe,
                    Kind::Socket => New::Socket,
                    Kind::CharDevice => New::CharDevice(a[4]),
                    Kind::BlockDevice => New::BlockDevice(a[4]),
                };
                let owner = Owner {
                    permissions: a[2] as u32 & 0o7777,
                    owner: a[3] as u32,
                    group: (a[3] >> 32) as u32,
                };
                answer[0] = files.create(a[0], name, new, owner, a[5] as Time)?;
                self.begin_use(clients, client, answer[0]);
            }
            Operation::Link => {
                let name = self.name(index, 0, a[2], &mut buffer)?;
                files.link(a[0], a[1], name, a[3] as Time)?;
            }
            Operation::Remove => {
                let name = self.name(index, 0, a[1], &mut buffer)?;
                files.remove(a[0], name, a[2] != 0, a[3] as Time)?;
            }
            Operation::Rename => {
                let (from_len, to_len) = (a[2] & 0xffff_ffff, a[2] >> 32);
                let mut to_buffer = [0; NAME_MAX];
                let from = self.name(index, 0, from_len, &mut buffer)?;
                let to = self.name(index, from_len, to_len, &mut to_buffer)?;
                files.rename(a[0], from, a[1], to, a[3] as Time)?;
            }
            Operation::Watch => {
                let watch = client << WATCH_BITS | a[1] as u32;
                files.watch(a[0], watch)?;
                clients.watches.push((client, a[0], watch));
            }
            Operation::StopWatching => {
                let watch = client << WATCH_BITS | a[1] as u32;
                files.stop_watching(a[0], watch);
                clients.watches.retain(|other| *other != (client, a[0], watch));
            }
            Operation::Disconnect => self.disconnect(clients, a[0] as u32 % CLIENTS, index),
            Operation::Release | Operation::Retain | Operation::Sync | Operation::Stop => {
                return Err(Error::INVALID);
            }
        }
        Ok(answer)
    }
}
