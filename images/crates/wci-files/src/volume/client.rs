use super::*;
use core::ops::Range;
use core::sync::atomic::{AtomicU32, Ordering};
use wci_file_system::{
    Attributes, Changes, Entry, Event, FileSystem, Kind, NAME_MAX, New, Node, Owner, Place,
    Position, Time, Watch, What,
};

/// How often to look for the answer before going to sleep. If the worker is awake, it answers within
/// a microsecond or two, and sleeping costs more than that.
const SPINS: u32 = 200;

/// A volume, as a container sees it. All threads of the container can use it at once.
pub struct VolumeClient<M: SharedMemory> {
    memory: M,
    /// Which container this is.
    client: u32,
    /// The slot that worked the last time. It is probably free again.
    last_slot: AtomicU32,
}

/// An event that was reported to a container.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Incoming {
    pub watch: Watch,
    pub what: What,
    pub cookie: u32,
    pub is_directory: bool,
    name: [u8; NAME_MAX],
    name_len: usize,
}

impl Incoming {
    pub fn event(&self) -> Event<'_> {
        let Incoming { watch, what, cookie, is_directory, .. } = *self;
        Event { watch, what, name: &self.name[..self.name_len], cookie, is_directory }
    }
}

/// A slot that this thread has taken. It becomes free again when this goes away.
struct Request<'a, M: SharedMemory> {
    volume: &'a VolumeClient<M>,
    index: u32,
}

impl<M: SharedMemory> Drop for Request<'_, M> {
    fn drop(&mut self) {
        free(&self.volume.memory, self.index);
    }
}

pub(super) fn free(memory: &impl SharedMemory, index: u32) {
    memory.store(slot(index) + SLOT_STATE, FREE);
    if memory.load(WAITING) > 0 {
        memory.add(FREED, 1);
        memory.wake(FREED);
    }
}

impl<M: SharedMemory> Request<'_, M> {
    fn memory(&self) -> &M {
        &self.volume.memory
    }

    /// Puts bytes into the slot's data.
    fn put(&self, offset: usize, bytes: &[u8]) {
        self.memory().write(data(self.index) + offset as u32, bytes);
    }

    fn send(&self, operation: Operation, arguments: &[u64]) {
        let (memory, slot) = (self.memory(), slot(self.index));
        set_numbers(memory, slot, arguments);
        memory.store(slot + SLOT_OPERATION, operation as u32);
        memory.store(slot + SLOT_STATE, state(SENT, self.volume.client));
        memory.set_bits(NEW + self.index / 32, 1 << (self.index % 32));
        memory.add(BELL, 1);
        memory.wake(BELL);
    }

    /// Sends the request, and waits for the answer.
    fn call(&self, operation: Operation, arguments: &[u64]) -> Result<Numbers> {
        let (memory, slot) = (self.memory(), slot(self.index));
        self.send(operation, arguments);
        let sent = state(SENT, self.volume.client);
        let is_answered = || memory.load(slot + SLOT_STATE) != sent;
        if !(0..SPINS).any(|_| is_answered()) {
            while !is_answered() {
                // The worker may have stopped in the meantime. Then nobody will ever answer.
                if memory.load(WORKER) == STOPPED {
                    return Err(Error::IO);
                }
                memory.sleep(slot + SLOT_STATE, sent, Some(1000));
            }
        }
        match memory.load(slot + SLOT_ERROR) {
            0 => Ok(numbers(memory, slot)),
            error => Err(Error(error as i32)),
        }
    }
}

impl<M: SharedMemory> VolumeClient<M> {
    /// Starts to use a volume. Fails if too many containers use it already.
    pub fn connect(memory: M) -> Result<Self> {
        let is_free = |client: &u32| memory.replace(CLIENT_TABLE + client, 0, 1);
        let client = (0..CLIENTS).find(is_free).ok_or(Error::BUSY)?;
        Ok(VolumeClient { memory, client, last_slot: AtomicU32::new(client) })
    }

    /// The number of this container. If the container is killed, somebody else has to pass this to
    /// `disconnect`.
    pub fn number(&self) -> u32 {
        self.client
    }

    /// Ends all uses and watches of a container. Its threads must not send any more requests.
    pub fn disconnect(&self, client: u32) -> Result<()> {
        self.request().call(Operation::Disconnect, &[client.into()]).map(drop)
    }

    /// Tells the worker to make everything safe, and to stop.
    pub fn stop_worker(&self) -> Result<()> {
        self.request().call(Operation::Stop, &[]).map(drop)
    }

    /// Takes the next event of `watch`, or returns nothing.
    pub fn next_event(&self) -> Option<Incoming> {
        let (memory, ring) = (&self.memory, ring(self.client));
        let read = memory.load(ring + RING_READ);
        if read == memory.load(ring + RING_WRITTEN) {
            return None;
        }
        let event = ring + RING_HEADER + read % EVENTS * EVENT;
        let word = |index: u32| memory.load(event + index);
        let name_len = (word(4) as usize).min(NAME_MAX);
        let mut incoming = Incoming {
            what: What::of(word(0)).unwrap_or(What::Attributes),
            watch: word(1),
            cookie: word(2),
            is_directory: word(3) != 0,
            name: [0; NAME_MAX],
            name_len,
        };
        memory.read((event + EVENT_HEADER) * 4, &mut incoming.name[..name_len]);
        memory.store(ring + RING_READ, read.wrapping_add(1));
        Some(incoming)
    }

    /// Whether events were lost since the last time, because there were too many at once.
    pub fn has_lost_events(&self) -> bool {
        self.memory.swap(ring(self.client) + RING_LOST, 0) != 0
    }

    /// Sleeps until there is an event, but not longer than this.
    pub fn wait_for_event(&self, milliseconds: Option<u32>) {
        let ring = ring(self.client);
        let read = self.memory.load(ring + RING_READ);
        self.memory.sleep(ring + RING_WRITTEN, read, milliseconds);
    }

    /// Takes a free slot. If there is none, this waits.
    fn request(&self) -> Request<'_, M> {
        let memory = &self.memory;
        let first = self.last_slot.load(Ordering::Relaxed);
        loop {
            let freed = memory.load(FREED);
            for index in (first..SLOTS).chain(0..first) {
                let taken = state(TAKEN, self.client);
                if memory.replace(slot(index) + SLOT_STATE, FREE, taken) {
                    self.last_slot.store(index, Ordering::Relaxed);
                    return Request { volume: self, index };
                }
            }
            // Say so first, and then look once more, so that nobody forgets to wake this thread.
            memory.add(WAITING, 1);
            if (0..SLOTS).all(|index| memory.load(slot(index) + SLOT_STATE) != FREE) {
                memory.sleep(FREED, freed, Some(100));
            }
            memory.add(WAITING, u32::MAX);
        }
    }

    /// A request with a name in its data.
    fn with_name(&self, name: &[u8]) -> Result<Request<'_, M>> {
        if name.len() > NAME_MAX {
            return Err(Error::NAME_TOO_LONG);
        }
        let request = self.request();
        request.put(0, name);
        Ok(request)
    }
}

impl<M: SharedMemory + Sync> FileSystem for VolumeClient<M> {
    fn root(&self) -> Node {
        crate::ROOT
    }

    fn lookup(&self, directory: Node, name: &[u8]) -> Result<(Node, Kind)> {
        let request = self.with_name(name)?;
        let numbers = request.call(Operation::Lookup, &[directory, name.len() as u64])?;
        Ok((numbers[0], Kind::of(numbers[1] as u32).ok_or(Error::IO)?))
    }

    fn attributes(&self, node: Node) -> Result<Attributes> {
        let n = self.request().call(Operation::Attributes, &[node])?;
        Ok(Attributes {
            kind: Kind::of(n[0] as u32).ok_or(Error::IO)?,
            permissions: n[0] as u32 & 0o7777,
            owner: n[1] as u32,
            group: (n[1] >> 32) as u32,
            links: n[2] as u32,
            size: n[3],
            blocks: n[4],
            device: n[5],
            read: n[6] as Time,
            modified: n[7] as Time,
            changed: n[8] as Time,
            created: n[9] as Time,
        })
    }

    fn read(&self, node: Node, mut position: u64, to: &mut dyn Output) -> Result<()> {
        while to.room() > 0 {
            let wanted = to.room().min(DATA as usize);
            let request = self.request();
            let read = request.call(Operation::Read, &[node, position, wanted as u64])?[0] as usize;
            self.memory.copy_out(data(request.index), to, read)?;
            if read < wanted {
                break;
            }
            position += read as u64;
        }
        Ok(())
    }

    fn list(
        &self,
        directory: Node,
        after: &[u8],
        each: &mut dyn FnMut(Entry) -> bool,
    ) -> Result<()> {
        let mut last = [0; NAME_MAX];
        let mut last_len = after.len().min(NAME_MAX);
        last[..last_len].copy_from_slice(&after[..last_len]);
        loop {
            // The caller often wants only a few entries, but it does not say so. The answer is copied
            // out completely, because `each` may take a while, and others need the slot.
            let mut entries = [0; LIST];
            let (len, is_complete) = {
                let request = self.with_name(&last[..last_len])?;
                let arguments = [directory, last_len as u64];
                let numbers = request.call(Operation::List, &arguments)?;
                let len = (numbers[0] as usize).min(LIST);
                self.memory.read(data(request.index), &mut entries[..len]);
                (len, numbers[1] != 0)
            };
            let mut rest = &entries[..len];
            while let Some((entry, name, more)) = split_entry(rest) {
                rest = more;
                let kind = Kind::of(entry.1).ok_or(Error::IO)?;
                if !each(Entry { name, node: entry.0, kind }) {
                    return Ok(());
                }
                last[..name.len()].copy_from_slice(name);
                last_len = name.len();
            }
            if is_complete || len == 0 {
                return Ok(());
            }
        }
    }

    fn read_link(&self, node: Node, to: &mut [u8]) -> Result<usize> {
        let request = self.request();
        let len = request.call(Operation::ReadLink, &[node])?[0] as usize;
        let copied = len.min(to.len());
        self.memory.read(data(request.index), &mut to[..copied]);
        Ok(len)
    }

    /// Nobody waits for this. The worker makes the slot free again.
    fn release(&self, node: Node) {
        let request = core::mem::ManuallyDrop::new(self.request());
        request.send(Operation::Release, &[node]);
    }

    fn retain(&self, node: Node) {
        let request = core::mem::ManuallyDrop::new(self.request());
        request.send(Operation::Retain, &[node]);
    }

    fn set_attributes(&self, node: Node, changes: &Changes) -> Result<()> {
        let c = changes;
        let fields = [
            c.permissions.map(u64::from),
            c.owner.map(u64::from),
            c.group.map(u64::from),
            c.size,
            c.read.map(|time| time as u64),
            c.modified.map(|time| time as u64),
            c.changed.map(|time| time as u64),
        ];
        let mut arguments = [node, 0, 0, 0, 0, 0, 0, 0, 0];
        for (index, field) in fields.into_iter().enumerate() {
            if let Some(field) = field {
                arguments[1] |= 1 << index;
                arguments[2 + index] = field;
            }
        }
        self.request().call(Operation::SetAttributes, &arguments).map(drop)
    }

    fn write(
        &self,
        node: Node,
        position: Position,
        from: &mut dyn Input,
        now: Time,
    ) -> Result<Range<u64>> {
        let mut position = match position {
            Position::At(position) => position,
            Position::End => END,
        };
        let mut start = None;
        loop {
            let len = from.left().min(DATA as usize);
            // If this is not all, the worker makes room for the rest at the end of the file, so that
            // nobody else's data gets in between.
            let more = if position == END { from.left() - len } else { 0 };
            let request = self.request();
            let copied = self.memory.copy_in(data(request.index), from, len);
            let arguments = [node, position, len as u64, more as u64, now as u64];
            match copied.and_then(|()| request.call(Operation::Write, &arguments)) {
                Ok(numbers) => {
                    let start = *start.get_or_insert(numbers[0]);
                    let is_all = numbers[1] - numbers[0] == len as u64;
                    position = numbers[1];
                    if !is_all || from.left() == 0 {
                        return Ok(start..position);
                    }
                }
                // What was written up to here counts.
                Err(error) => return start.map(|start| start..position).ok_or(error),
            }
        }
    }

    fn create(
        &self,
        directory: Node,
        name: &[u8],
        new: New,
        owner: Owner,
        now: Time,
    ) -> Result<Node> {
        let (target, device) = match new {
            New::Symlink(target) => (target, 0),
            New::CharDevice(device) | New::BlockDevice(device) => (&[][..], device),
            _ => (&[][..], 0),
        };
        if target.len() > DATA as usize - NAME_MAX {
            return Err(Error::NAME_TOO_LONG);
        }
        let request = self.with_name(name)?;
        request.put(name.len(), target);
        let lengths = name.len() as u64 | (target.len() as u64) << 32;
        let ids = u64::from(owner.owner) | u64::from(owner.group) << 32;
        let mode = u64::from(new.kind() as u32 | owner.permissions & 0o7777);
        let arguments = [directory, lengths, mode, ids, device, now as u64];
        Ok(request.call(Operation::Create, &arguments)?[0])
    }

    fn link(&self, node: Node, directory: Node, name: &[u8], now: Time) -> Result<()> {
        let arguments = [node, directory, name.len() as u64, now as u64];
        self.with_name(name)?.call(Operation::Link, &arguments).map(drop)
    }

    fn remove(&self, directory: Node, name: &[u8], is_directory: bool, now: Time) -> Result<()> {
        let arguments = [directory, name.len() as u64, is_directory.into(), now as u64];
        self.with_name(name)?.call(Operation::Remove, &arguments).map(drop)
    }

    fn rename(
        &self,
        from_directory: Node,
        from: &[u8],
        to_directory: Node,
        to: &[u8],
        now: Time,
    ) -> Result<()> {
        if to.len() > NAME_MAX {
            return Err(Error::NAME_TOO_LONG);
        }
        let request = self.with_name(from)?;
        request.put(from.len(), to);
        let lengths = from.len() as u64 | (to.len() as u64) << 32;
        let arguments = [from_directory, to_directory, lengths, now as u64];
        request.call(Operation::Rename, &arguments).map(drop)
    }

    fn sync(&self, node: Node) -> Result<()> {
        self.request().call(Operation::Sync, &[node]).map(drop)
    }

    fn watch(&self, node: Node, watch: Watch) -> Result<()> {
        check_watch(watch)?;
        self.request().call(Operation::Watch, &[node, watch.into()]).map(drop)
    }

    fn stop_watching(&self, node: Node, watch: Watch) {
        if check_watch(watch).is_ok() {
            let _ = self.request().call(Operation::StopWatching, &[node, watch.into()]);
        }
    }
}

/// How many bytes of entries fit into one answer.
pub(super) const LIST: usize = 4096;
/// Node, type and length of the name.
pub(super) const ENTRY_HEADER: usize = 13;

type EntryParts = (Node, u32);

/// Takes the first entry off a list.
fn split_entry(list: &[u8]) -> Option<(EntryParts, &[u8], &[u8])> {
    let (header, rest) = list.split_at_checked(ENTRY_HEADER)?;
    let node = u64::from_le_bytes(header[..8].try_into().unwrap());
    let kind = u32::from_le_bytes(header[8..12].try_into().unwrap());
    let (name, rest) = rest.split_at_checked(header[12].into())?;
    Some(((node, kind), name, rest))
}

/// The memory of a slot, for reading and writing data on the side of the worker.
pub(super) struct SlotData<'a, M> {
    pub memory: &'a M,
    pub address: u32,
    pub len: usize,
}

impl<M: SharedMemory> Output for SlotData<'_, M> {
    fn room(&self) -> usize {
        self.len
    }

    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.memory.write(self.address, bytes);
        Output::advance(self, bytes.len());
        Ok(())
    }

    fn write_zeros(&mut self, mut len: usize) -> Result<()> {
        while len > 0 {
            let part = len.min(4096);
            Output::write(self, &[0; 4096][..part])?;
            len -= part;
        }
        Ok(())
    }

    fn place(&mut self) -> Place<&mut [u8]> {
        Place::Elsewhere { address: self.address, len: self.len }
    }

    fn advance(&mut self, len: usize) {
        self.address += len as u32;
        self.len -= len;
    }
}

impl<M: SharedMemory> Input for SlotData<'_, M> {
    fn left(&self) -> usize {
        self.len
    }

    fn read(&mut self, to: &mut [u8]) -> Result<()> {
        self.memory.read(self.address, to);
        Input::advance(self, to.len());
        Ok(())
    }

    fn place(&self) -> Place<&[u8]> {
        Place::Elsewhere { address: self.address, len: self.len }
    }

    fn advance(&mut self, len: usize) {
        self.address += len as u32;
        self.len -= len;
    }
}
