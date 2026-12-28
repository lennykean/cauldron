// `internalBinding('messaging')`: message channels inside of this thread, and `structuredClone`. node_messaging.cc.

import { environment, privateSymbols, symbols } from '../environment.ts';
import { codedError } from '../failures.ts';
import { canDetach } from './buffer.ts';
import { HandleWrap } from '../handle.ts';
import { whenReady } from '../loop.ts';
import { clone, Module, NativeDOMException } from '../natives.ts';
import type { Letter } from '../office.ts';
import { callBack } from '../requests.ts';
import { currentOffice, hasObjects, onMail, openOffice, shareObject, takeObjects } from '../threads.ts';
import { Deserializer, IS_HOST, Serializer } from './serdes.ts';

const Mode = { None: 0, Transferable: 1, Cloneable: 2 } as const;
const modeSymbol = privateSymbols.transfer_mode_private_symbol!;
const untransferable = privateSymbols.untransferable_object_private_symbol!;
const cloneSymbol = symbols.messaging_clone_symbol!;
const transferSymbol = symbols.messaging_transfer_symbol!;
const transferListSymbol = symbols.messaging_transfer_list_symbol!;
const deserializeSymbol = symbols.messaging_deserialize_symbol!;

/** Objects of our bindings that never change. So a copy of one is the same one. */
export class Shared {
  readonly #copy: (() => object) | undefined;

  /** `copy` is for those of which every message has an own one. `lib/` changes the prototype of some, so it is no method. */
  constructor(copy?: () => object) {
    this.#copy = copy;
  }

  static is(value: object): value is Shared {
    return #copy in value;
  }
  static copy(value: Shared): object {
    return value.#copy?.() ?? value;
  }
}

interface Message {
  value: unknown;
  ports: object[] | undefined;
}

/**
 * What a port has to deliver, and who gets what is posted there. This is no part of the object that programs see: `lib/`
 * gives that one other parents, so it cannot rely on having methods.
 */
class Port {
  readonly object: HandleWrap;
  readonly queue: Message[] = [];
  partners: Port[] = [];
  isReceiving = false;
  /** Where its messages are in the memory of all threads, if the other side is in another one. */
  address = 0;
  #isScheduled = false;

  constructor(object: HandleWrap) {
    this.object = object;
  }

  schedule(): void {
    if (!this.isReceiving || this.#isScheduled || !(this.queue.length || this.#hasRemote())) return;
    this.#isScheduled = true;
    whenReady(() => {
      this.#isScheduled = false;
      if (!this.isReceiving) return;
      this.deliver();
      this.schedule();
    });
  }

  #hasRemote(): boolean {
    return this.address !== 0 && currentOffice()!.hasMessage(this.address);
  }

  /** The next message. What came from this thread was there first. */
  take(): Message | undefined {
    const message = this.queue.shift();
    if (message || !this.address) return message;
    const letter = currentOffice()!.take(this.address, hasObjects);
    return letter && open(letter);
  }

  deliver(): boolean {
    let message: Message | undefined;
    let type = 'message';
    try {
      message = this.take();
    } catch (error) {
      [message, type] = [{ value: error, ports: undefined }, 'messageerror'];
    }
    if (!message) return false;
    (this.object as any)[emitSymbol] = environment.perContext.emitMessage;
    callBack(this.object as any, emitSymbol, message.value, message.ports, type);
    return true;
  }

  /** Another thread has done something. */
  look(): void {
    this.schedule();
    if (!this.queue.length && currentOffice()!.isOver(this.address)) whenReady(() => closePort.call(this.object));
  }

  post(value: unknown, transfer: object[]): boolean | undefined {
    if (this.address && HandleWrap.isOpen(this.object)) {
      currentOffice()!.post(this.address, close(value, transfer, this.object));
      return true;
    }
    const message = pack(value, transfer, this.object);
    if (!HandleWrap.isOpen(this.object)) return undefined;
    // All but the last one need a copy of their own.
    this.partners.forEach((partner, index) => {
      const own = index ? pack(message.value, [], this.object) : message;
      partner.queue.push({ value: own.value, ports: message.ports });
      partner.schedule();
    });
    return true;
  }

  /** From now on, this one is at an address. */
  settle(address: number): void {
    this.address = address;
    remotes.add(this);
    this.look();
  }

  /** Gives up what it has, because it goes to another thread. Returns its address there. */
  leave(): number {
    let { address } = this;
    const office = openOffice();
    if (address) {
      if (this.queue.length) throw cloneError('A port with messages from its own thread cannot go to another one');
      office.move(address, 0);
    } else {
      const [partner] = this.partners;
      const waiting = this.queue.splice(0).map(({ value, ports: more }) => close(value, more ?? []));
      const channel = office.addChannel(0, office.thread);
      [address] = channel;
      for (const letter of waiting) office.post(channel[1], letter);
      if (partner) partner.partners = [];
      this.partners = [];
      if (partner) partner.settle(channel[1]);
      else office.close(channel[1]);
    }
    this.address = 0;
    remotes.delete(this);
    HandleWrap.prototype.close.call(this.object);
    return address;
  }

  release(): void {
    if (this.address) {
      currentOffice()!.close(this.address);
      this.address = 0;
      remotes.delete(this);
    }
    const { partners } = this;
    this.partners = [];
    for (const partner of partners) {
      partner.partners = partner.partners.filter((other) => other !== this);
      // The other side gets what it has still to get, and closes as well.
      if (!partner.partners.length) whenReady(() => closePort.call(partner.object));
    }
  }
}

/** Those that other threads can say something to. */
const remotes = new Set<Port>();
onMail(() => {
  for (const port of [...remotes]) if (port.address) port.look();
});

const emitSymbol = Symbol('emitMessage');
const ports = new WeakMap<object, Port>();
const isPort = (value: unknown): value is HandleWrap => typeof value === 'object' && value !== null && ports.has(value);

function portOf(value: unknown): Port {
  if (isPort(value)) return ports.get(value)!;
  throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "port" argument must be a MessagePort instance');
}

function closePort(this: HandleWrap): void {
  if (!HandleWrap.isOpen(this)) return;
  portOf(this).release();
  HandleWrap.prototype.close.call(this);
}

/** The class that programs see. */
function MessagePort(): never {
  throw codedError(TypeError, 'ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
}
Object.setPrototypeOf(MessagePort, HandleWrap);
Object.setPrototypeOf(MessagePort.prototype, HandleWrap.prototype);
const methods = {
  postMessage(this: HandleWrap, value: unknown, options?: unknown): boolean | undefined {
    if (!arguments.length) {
      throw codedError(TypeError, 'ERR_MISSING_ARGS', 'Not enough arguments to MessagePort.postMessage');
    }
    return portOf(this).post(value, transferListOf(options));
  },
  start(this: HandleWrap): void {
    const port = portOf(this);
    port.isReceiving = true;
    port.schedule();
  },
  close: closePort,
};
for (const [name, value] of Object.entries(methods)) {
  Object.defineProperty(MessagePort.prototype, name, { value, writable: true, enumerable: false, configurable: true });
}

function makePort(): HandleWrap {
  const object = Reflect.construct(HandleWrap, ['MESSAGEPORT'], MessagePort) as HandleWrap;
  ports.set(object, new Port(object));
  HandleWrap.setActive(object, true);
  (object as any)[symbols.oninit!]?.();
  return object;
}

/** The object for a port that has come to this thread. */
export function makeRemotePort(address: number): HandleWrap {
  const object = makePort();
  portOf(object).settle(address);
  return object;
}

function entangle(first: HandleWrap, second: HandleWrap): void {
  portOf(first).partners.push(portOf(second));
  portOf(second).partners.push(portOf(first));
}

function MessageChannel(this: { port1: HandleWrap; port2: HandleWrap }): void {
  if (!new.target) throw codedError(TypeError, 'ERR_CONSTRUCT_CALL_REQUIRED', "Class constructor MessageChannel cannot be invoked without 'new'");
  this.port1 = makePort();
  this.port2 = makePort();
  entangle(this.port1, this.port2);
}

const channels = new Map<string, Set<HandleWrap>>();

function broadcastChannel(name: string): HandleWrap {
  const port = makePort();
  const others = channels.get(name) ?? new Set();
  channels.set(name, others);
  if (currentOffice()) portOf(port).settle(currentOffice()!.joinGroup(name));
  for (const other of others) {
    if (!HandleWrap.isOpen(other)) others.delete(other);
    else if (!currentOffice()) entangle(port, other);
  }
  others.add(port);
  return port;
}

/** Before the second thread is there: from then on, all of them get what one says. */
export function shareChannels(): void {
  if (currentOffice()) return;
  const office = openOffice();
  for (const [name, members] of channels) {
    for (const member of members) {
      if (!HandleWrap.isOpen(member)) continue;
      portOf(member).partners = [];
      portOf(member).settle(office.joinGroup(name));
    }
  }
}

function transferListOf(options: unknown): object[] {
  if (options === undefined || options === null) return [];
  const list = Symbol.iterator in Object(options) ? options : (options as { transfer?: unknown }).transfer;
  return list === undefined ? [] : [...(list as Iterable<object>)];
}

const cloneError = (text: string): Error => new environment.perContext.DOMException(text, 'DataCloneError');

/** Copies a value as if it went to another thread. */
function pack(value: unknown, transfer: object[], source?: object): Message {
  const given: object[] = [];
  const buffers: object[] = [];
  /** What the browser cannot copy, by the placeholders that stand for it meanwhile. */
  const special = new Map<object, () => unknown>();
  for (const object of transfer) {
    if ((object as any)[untransferable] !== undefined || !canDetach(object)) throw cloneError('Object that needs transfer was found in message but not listed in transferList');
    if (isPort(object)) {
      if (object === source) throw cloneError('Transfer list contains source port');
      given.push(object);
      special.set(object, () => object);
    } else if ((object as any)[modeSymbol] & Mode.Transferable) {
      special.set(object, () => revive((object as any)[transferSymbol]()));
    } else {
      buffers.push(object);
    }
  }
  const { copy, holes } = replaceSpecial(value, special);
  let result: unknown;
  try {
    result = clone(copy, { transfer: buffers });
  } catch (error) {
    if (!(error instanceof NativeDOMException)) throw error;
    throw cloneError(error.message.replace(/^Failed to execute '\w+' on '\w+': /, ''));
  }
  return { value: fillHoles(result, holes), ports: given.length ? given : undefined };
}

// --- Messages for other threads, which are bytes ------------------------------------------------------------------

/** What stands for an object that is not bytes. */
const Kind = { Port: 0, Object: 1, Class: 2 } as const;

/** Not for messages that stay in this thread. */
function close(value: unknown, transfer: object[], source?: object): Letter {
  const buffers = transfer.filter((object) => object instanceof ArrayBuffer);
  for (const object of transfer) {
    if ((object as any)[untransferable] !== undefined || !canDetach(object)) throw cloneError('Object that needs transfer was found in message but not listed in transferList');
    if (object === source) throw cloneError('Transfer list contains source port');
  }
  const [found, objects]: [object[], unknown[]] = [[], []];
  const writer = new Serializer();
  const share = (object: unknown): number => {
    if (!objects.includes(object)) objects.push(object);
    return objects.indexOf(object);
  };
  writer._getDataCloneError = function (message: string) { return cloneError(message); } as any;
  writer._getSharedArrayBufferId = share;
  writer[IS_HOST] = (object: any) => isPort(object) || Shared.is(object) || object instanceof Module
    || (object[modeSymbol] & (Mode.Cloneable | Mode.Transferable)) !== 0;
  writer._writeHostObject = (object: any) => {
    if (isPort(object)) {
      if (!transfer.includes(object) && !inner.has(object)) throw cloneError('Object that needs transfer was found in message but not listed in transferList');
      if (!found.includes(object)) found.push(object);
      writer.writeUint32(Kind.Port);
      return writer.writeUint32(found.indexOf(object));
    }
    if (object instanceof Module) {
      writer.writeUint32(Kind.Object);
      return writer.writeUint32(share(object));
    }
    if (Shared.is(object)) throw cloneError('Keys, lists of addresses and the content of a Blob cannot go to another thread in the Node of Cauldron yet');
    const isMoved = transfer.includes(object);
    if (!isMoved && !(object[modeSymbol] & Mode.Cloneable)) throw cloneError('Object that needs transfer was found in message but not listed in transferList');
    // The ports in it come along by themselves.
    if (isMoved) for (const port of object[transferListSymbol]?.() ?? []) inner.add(port);
    const { data, deserializeInfo } = object[isMoved ? transferSymbol : cloneSymbol]();
    writer.writeUint32(Kind.Class);
    writer.writeValue(deserializeInfo);
    writer.writeValue(data);
  };
  const inner = new Set<object>();
  writer.writeHeader();
  writer.writeValue(value);
  // All ports of the list go, also those that are not in the message.
  for (const object of transfer) if (isPort(object) && !found.includes(object)) found.push(object);
  for (const port of found) if (!HandleWrap.isOpen(port as HandleWrap)) throw cloneError('MessagePort in transfer list is already detached');
  const bytes = writer.releaseBuffer() as Uint8Array<ArrayBuffer>;
  for (const buffer of buffers) clone(buffer, { transfer: [buffer] });
  return { bytes, ports: found.map((port) => portOf(port).leave()), objects: objects.map(shareObject) };
}

function open({ bytes, ports: addresses, objects: keys }: Letter): Message {
  const moved = addresses.map(makeRemotePort);
  const objects = takeObjects(keys);
  const reader = new Deserializer(bytes);
  objects.forEach((object, index) => { if (object instanceof SharedArrayBuffer) reader.transferArrayBuffer(index, object); });
  reader._readHostObject = () => {
    const kind = reader.readUint32();
    if (kind === Kind.Port) return moved[reader.readUint32()]!;
    if (kind === Kind.Object) return objects[reader.readUint32()] as object;
    const object = createObject(reader.readValue() as string) as any;
    object[deserializeSymbol](reader.readValue());
    return object;
  };
  reader.readHeader();
  return { value: reader.readValue(), ports: moved.length ? moved : undefined };
}

/** Makes an object of a class of `lib/` from what it has said about itself. */
function revive({ data, deserializeInfo }: { data: unknown; deserializeInfo: string }): unknown {
  const object = createObject(deserializeInfo) as any;
  object[deserializeSymbol](pack(data, []).value);
  return object;
}

let createObject: (info: string) => object = () => ({});

const isPlain = (value: object): boolean => {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
};

/**
 * Finds the objects in a value that only Node can copy. Most values have none, and then nothing changes. The others
 * go through a copy of the outer objects, in which holes stand for them.
 */
function replaceSpecial(value: unknown, special: Map<object, () => unknown>): { copy: unknown; holes: Hole[] } {
  const seen = new Map<object, object>();
  const holes: Hole[] = [];
  let hasSpecial = false;
  const isSpecial = (object: any): boolean => special.has(object) || Shared.is(object) || (object[modeSymbol] & Mode.Cloneable) !== 0
    || isPort(object);
  const search = (item: unknown, depth: number): void => {
    if (hasSpecial || typeof item !== 'object' || item === null || seen.has(item) || depth > 64) return;
    seen.set(item, item);
    if (isSpecial(item)) hasSpecial = true;
    else if (Array.isArray(item)) item.forEach((entry) => search(entry, depth + 1));
    else if (isPlain(item)) Object.values(item).forEach((entry) => search(entry, depth + 1));
    else if (item instanceof Map) item.forEach((entry, key) => { search(key, depth + 1); search(entry, depth + 1); });
    else if (item instanceof Set) item.forEach((entry) => search(entry, depth + 1));
  };
  search(value, 0);
  if (!hasSpecial) return { copy: value, holes };
  seen.clear();
  const made = new Map<object, unknown>();
  const reviveOnce = (object: any): unknown => {
    if (!made.has(object)) made.set(object, special.get(object)?.() ?? cloneSpecial(object));
    return made.get(object);
  };
  const copyOf = (item: unknown, path: PropertyKey[]): unknown => {
    if (typeof item !== 'object' || item === null) return item;
    if (seen.has(item)) return seen.get(item);
    if (isSpecial(item)) {
      holes.push({ path, value: reviveOnce(item) });
      return undefined;
    }
    if (Array.isArray(item)) {
      const copy: unknown[] = [];
      seen.set(item, copy);
      item.forEach((entry, index) => (copy[index] = copyOf(entry, [...path, index])));
      return copy;
    }
    if (isPlain(item)) {
      const copy: Record<string, unknown> = {};
      seen.set(item, copy);
      for (const [key, entry] of Object.entries(item)) copy[key] = copyOf(entry, [...path, key]);
      return copy;
    }
    return item;
  };
  return { copy: copyOf(value, []), holes };
}

interface Hole {
  path: PropertyKey[];
  value: unknown;
}

function cloneSpecial(object: any): unknown {
  if (Shared.is(object)) return Shared.copy(object);
  if (isPort(object)) throw cloneError('Object that needs transfer was found in message but not listed in transferList');
  // What a clone needs to take along.
  void object[transferListSymbol]?.();
  return revive(object[cloneSymbol]());
}

function fillHoles(value: unknown, holes: Hole[]): unknown {
  for (const { path, value: item } of holes) {
    if (!path.length) return item;
    let holder = value as any;
    for (const key of path.slice(0, -1)) holder = holder[key];
    holder[path.at(-1)!] = item;
  }
  return value;
}

export const makeMessaging = () => ({
  MessageChannel,
  MessagePort,
  broadcastChannel,
  stopMessagePort(port: unknown) {
    portOf(port).isReceiving = false;
  },
  drainMessagePort(port: unknown) {
    while (portOf(port).deliver());
  },
  receiveMessageOnPort(port: unknown) {
    const message = portOf(port).take();
    return message ? message.value : symbols.no_message_symbol;
  },
  moveMessagePortToContext: (port: unknown) => port,
  setDeserializerCreateObjectFunction(create: typeof createObject) {
    createObject = create;
  },
  structuredClone: (value: unknown, options?: { transfer?: object[] }) =>
    pack(value, options?.transfer ? [...options.transfer] : []).value,
  exposeLazyDOMExceptionProperty(target: object) {
    Object.defineProperty(target, 'DOMException', {
      value: environment.perContext.DOMException, writable: true, enumerable: false, configurable: true,
    });
  },
  get DOMException() {
    return environment.perContext.DOMException;
  },
});
