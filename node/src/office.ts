// Messages between the threads of one Node, in memory that all of them share.
//
// The browser gives a message only to a thread that does nothing. In Node, a thread can sleep until another one wakes
// it, and then take the message at once with `receiveMessageOnPort`. Many extensions make something synchronous that way.
// So messages are bytes here, and the ports are records next to them. An address is a place in this memory, and the same
// for all threads. A port moves to another thread together with everything that waits there.

import { wait } from './natives.ts';

/** The first numbers. Behind them is what `allocate` gives away. */
const LOCK = 0;
const TOP = 1;
const NEXT_THREAD = 2;
const LAST_KEY = 3;
const PORTS = 4;
const GROUPS = 5;
const FREE = 8;
const FIRST_BLOCK = 256;

const Thread = { Mail: 0, IsOver: 1, Size: 8 } as const;
const Port = { Thread: 0, Partner: 1, First: 2, Last: 3, Group: 4, Next: 5, Before: 6, Size: 32 } as const;
/** The numbers of the ports, those of the objects, and the bytes come after these. */
const Message = { Next: 0, Size: 1, Ports: 2, Objects: 3, Head: 4 } as const;
const Group = { Next: 0, Size: 1, Name: 2 } as const;

const START_SIZE = 1 << 16;
const MOST_SIZE = 1 << 29;

export interface Letter {
  bytes: Uint8Array<ArrayBuffer>;
  /** The addresses of ports that come along. */
  ports: number[];
  /** What is not bytes, such as shared memory, has a number. It comes another way. */
  objects: number[];
}

export class Office {
  readonly memory: SharedArrayBuffer;
  readonly #words: Int32Array;
  readonly #bytes: Uint8Array;
  /** The record of the thread that uses this object. */
  thread = 0;

  constructor(memory?: SharedArrayBuffer) {
    this.memory = memory ?? new (SharedArrayBuffer as any)(START_SIZE, { maxByteLength: MOST_SIZE }) as SharedArrayBuffer;
    // Without a length, both grow with the memory.
    this.#words = new Int32Array(this.memory);
    this.#bytes = new Uint8Array(this.memory);
    if (!memory) this.#words[TOP] = FIRST_BLOCK;
  }

  /** Only one thread at a time may read or change the records. */
  #alone<T>(act: () => T): T {
    const words = this.#words;
    if (Atomics.compareExchange(words, LOCK, 0, 1) !== 0) {
      while (Atomics.exchange(words, LOCK, 2) !== 0) wait(words, LOCK, 2);
    }
    // Somebody has ended this thread. It must not be in the middle of something when that happens.
    const isOver = this.thread && words[this.thread / 4 + Thread.IsOver];
    try {
      if (!isOver) return act();
    } finally {
      if (Atomics.exchange(words, LOCK, 0) === 2) Atomics.notify(words, LOCK, 1);
    }
    for (;;) wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }

  #get(address: number, field: number): number {
    return this.#words[address / 4 + field]!;
  }

  #set(address: number, field: number, value: number): void {
    this.#words[address / 4 + field] = value;
  }

  /** Blocks have a power of two as their size, so those that are free fit again. All of it is zero. */
  #allocate(size: number): number {
    const kind = Math.max(28 - Math.clz32(size + 7), 0) + 1;
    const whole = 8 << kind;
    let block = this.#words[FREE + kind]!;
    if (block) {
      this.#words[FREE + kind] = this.#get(block, 2);
    } else {
      block = this.#words[TOP]!;
      const end = block + whole;
      if (end > this.memory.byteLength) {
        if (end > MOST_SIZE) throw new RangeError('Too many messages are on their way between threads');
        (this.memory as any).grow(Math.min(Math.max(end, 2 * this.memory.byteLength), MOST_SIZE));
      }
      this.#words[TOP] = end;
    }
    this.#bytes.fill(0, block, block + whole);
    this.#words[block / 4] = kind;
    return block + 8;
  }

  #free(address: number): void {
    const kind = this.#get(address, -2);
    this.#set(address, 0, this.#words[FREE + kind]!);
    this.#words[FREE + kind] = address - 8;
  }

  // --- Threads ---------------------------------------------------------------------------------------------

  addThread(): { thread: number; id: number } {
    return this.#alone(() => ({ thread: this.#allocate(4 * Thread.Size), id: this.#words[NEXT_THREAD]!++ }));
  }

  /** The number that wakes this thread when it changes, and where it is. */
  get mail(): { words: Int32Array; index: number } {
    return { words: this.#words, index: this.thread / 4 + Thread.Mail };
  }

  /** Has something changed at a port of this thread? */
  takeMail(): boolean {
    return Atomics.exchange(this.#words, this.thread / 4 + Thread.Mail, 0) !== 0;
  }

  #tell(thread: number): void {
    if (!thread) return;
    Atomics.store(this.#words, thread / 4 + Thread.Mail, 1);
    Atomics.notify(this.#words, thread / 4 + Thread.Mail);
  }

  /** For whoever ends a thread: from now on, that one does nothing here, and its ports are closed. */
  endThread(thread: number): void {
    this.#alone(() => {
      this.#set(thread, Thread.IsOver, 1);
      for (let port = this.#words[PORTS]!; port;) {
        const next = this.#get(port, Port.Next);
        if (this.#get(port, Port.Thread) === thread) {
          this.#close(port);
          // This may have closed the next one as well.
          port = this.#words[PORTS]!;
        } else {
          port = next;
        }
      }
    });
  }

  // --- Ports -------------------------------------------------------------------------------------------------

  #addPort(thread: number): number {
    const port = this.#allocate(Port.Size);
    const first = this.#words[PORTS]!;
    this.#set(port, Port.Thread, thread);
    this.#set(port, Port.Next, first);
    if (first) this.#set(first, Port.Before, port);
    this.#words[PORTS] = port;
    return port;
  }

  /** Two ports for each other. A port without a thread is on its way to one. */
  addChannel(one: number, other: number): [number, number] {
    return this.#alone(() => {
      const [first, second] = [this.#addPort(one), this.#addPort(other)];
      this.#set(first, Port.Partner, second);
      this.#set(second, Port.Partner, first);
      return [first, second];
    });
  }

  /** A port for everything that others with this name say. */
  joinGroup(name: string): number {
    const text = new TextEncoder().encode(name);
    return this.#alone(() => {
      const isIt = (group: number) => this.#get(group, Group.Size) === text.length
        && text.every((byte, index) => this.#bytes[group + 4 * Group.Name + index] === byte);
      let group = this.#words[GROUPS]!;
      while (group && !isIt(group)) group = this.#get(group, Group.Next);
      if (!group) {
        group = this.#allocate(4 * Group.Name + text.length);
        this.#set(group, Group.Size, text.length);
        this.#bytes.set(text, group + 4 * Group.Name);
        this.#set(group, Group.Next, this.#words[GROUPS]!);
        this.#words[GROUPS] = group;
      }
      const port = this.#addPort(this.thread);
      this.#set(port, Port.Group, group);
      return port;
    });
  }

  /** The port belongs to another thread now, or to none while it is on its way. */
  move(port: number, thread: number): void {
    this.#alone(() => {
      this.#set(port, Port.Thread, thread);
      this.#tell(thread);
    });
  }

  close(port: number): void {
    this.#alone(() => this.#close(port));
  }

  #close(port: number): void {
    const partner = this.#get(port, Port.Partner);
    if (partner) {
      this.#set(partner, Port.Partner, 0);
      this.#tell(this.#get(partner, Port.Thread));
    }
    const [before, next] = [this.#get(port, Port.Before), this.#get(port, Port.Next)];
    if (before) this.#set(before, Port.Next, next);
    else this.#words[PORTS] = next;
    if (next) this.#set(next, Port.Before, before);
    let message = this.#get(port, Port.First);
    this.#free(port);
    while (message) {
      // Nobody gets them any more, and so nobody gets the ports in them either.
      const ports = this.#numbers(message, Message.Head, this.#get(message, Message.Ports));
      const following = this.#get(message, Message.Next);
      this.#free(message);
      ports.forEach((other) => this.#close(other));
      message = following;
    }
  }

  /** Will nothing more ever come here? */
  isOver(port: number): boolean {
    return this.#alone(() => !this.#get(port, Port.First) && !this.#get(port, Port.Partner) && !this.#get(port, Port.Group));
  }

  // --- Messages -----------------------------------------------------------------------------------------------

  newKey(): number {
    return Atomics.add(this.#words, LAST_KEY, 1) + 1;
  }

  #numbers(address: number, field: number, count: number): number[] {
    return [...this.#words.subarray(address / 4 + field, address / 4 + field + count)];
  }

  /** Puts a message where the other side of this port gets it. The ports in it have to be on their way already. */
  post(port: number, letter: Letter): void {
    this.#alone(() => {
      const partner = this.#get(port, Port.Partner);
      if (partner) return this.#add(partner, letter);
      const group = this.#get(port, Port.Group);
      if (!group) return letter.ports.forEach((other) => this.#close(other));
      for (let other = this.#words[PORTS]!; other; other = this.#get(other, Port.Next)) {
        if (other !== port && this.#get(other, Port.Group) === group) this.#add(other, letter);
      }
    });
  }

  #add(port: number, { bytes, ports, objects }: Letter): void {
    const message = this.#allocate(4 * (Message.Head + ports.length + objects.length) + bytes.length);
    this.#set(message, Message.Size, bytes.length);
    this.#set(message, Message.Ports, ports.length);
    this.#set(message, Message.Objects, objects.length);
    this.#words.set([...ports, ...objects], message / 4 + Message.Head);
    this.#bytes.set(bytes, message + 4 * (Message.Head + ports.length + objects.length));
    const last = this.#get(port, Port.Last);
    if (last) this.#set(last, Message.Next, message);
    else this.#set(port, Port.First, message);
    this.#set(port, Port.Last, message);
    this.#tell(this.#get(port, Port.Thread));
  }

  /** Takes the next message, unless `isReady` says that some of its objects are not here yet. */
  take(port: number, isReady: (objects: number[]) => boolean): Letter | undefined {
    return this.#alone(() => {
      const message = this.#get(port, Port.First);
      if (!message) return undefined;
      const [size, portCount, objectCount] = this.#numbers(message, Message.Size, 3) as [number, number, number];
      const objects = this.#numbers(message, Message.Head + portCount, objectCount);
      if (!isReady(objects)) return undefined;
      const ports = this.#numbers(message, Message.Head, portCount);
      const at = message + 4 * (Message.Head + portCount + objectCount);
      const bytes = new Uint8Array(size);
      bytes.set(this.#bytes.subarray(at, at + size));
      const next = this.#get(message, Message.Next);
      this.#set(port, Port.First, next);
      if (!next) this.#set(port, Port.Last, 0);
      this.#free(message);
      for (const other of ports) this.#set(other, Port.Thread, this.thread);
      return { bytes, ports, objects };
    });
  }

  /** Is there a message, complete or not? */
  hasMessage(port: number): boolean {
    return this.#alone(() => this.#get(port, Port.First) !== 0);
  }
}
