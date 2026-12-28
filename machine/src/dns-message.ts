// DNS messages (RFC 1035), as far as a name server for containers needs them.

import { formatAddress, parseAddress } from './addresses.ts';

export const TYPE = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, OPT: 41, ANY: 255 } as const;

export const CODE = { ok: 0, badFormat: 1, failure: 2, noSuchName: 3, notImplemented: 4, refused: 5 } as const;

/** Extended errors (RFC 8914), which say more than the plain code. `dig` shows them. */
export const REASON = { blocked: 15, networkError: 23 } as const;

/** The number of the option that has an extended error. */
const EXTENDED_ERROR = 15;

const IN = 1;
const HEADER = 12;
/** What a client can take over UDP if it does not say. */
const SMALLEST_LIMIT = 512;

export interface Query {
  id: number;
  opcode: number;
  /** Whether the client asked us to look further, which our answer has to repeat. */
  recursion: boolean;
  /** As it was asked, without the dot at the end. Clients compare upper and lower case. */
  name: string;
  type: number;
  class: number;
  /** The question as it was sent, to repeat it in the answer. */
  question: Uint8Array;
  /** The largest answer over UDP, if the client uses EDNS (RFC 6891). */
  edns: number | null;
}

/** Reads a question. Returns null if this is not one that can be answered. */
export function readQuery(message: Uint8Array): Query | 'badFormat' | null {
  if (message.length < HEADER) return null;
  const view = new DataView(message.buffer, message.byteOffset, message.length);
  const flags = view.getUint16(2);
  // An answer. To answer it could start a conversation that never ends.
  if (flags & 0x8000) return null;
  if (view.getUint16(4) !== 1) return 'badFormat';
  const name = readName(message, HEADER);
  if (!name || name.end + 4 > message.length) return 'badFormat';
  const end = name.end + 4;
  return {
    id: view.getUint16(0),
    opcode: (flags >> 11) & 15,
    recursion: (flags & 0x100) !== 0,
    name: name.text,
    type: view.getUint16(name.end),
    class: view.getUint16(name.end + 2),
    question: message.slice(HEADER, end),
    // The OPT record is the only one that a question can have. Its name is empty.
    edns: message.length >= end + 11 && message[end] === 0 && view.getUint16(end + 1) === TYPE.OPT ? view.getUint16(end + 3) : null,
  };
}

/** Reads a name, without the dot at the end. Follows pointers to other parts of the message. */
function readName(message: Uint8Array, position: number): { text: string; end: number } | null {
  const labels: string[] = [];
  let end = -1;
  let size = 0;
  for (;;) {
    const length = message[position];
    if (length === undefined) return null;
    if (length >= 0xc0) {
      const target = ((length & 0x3f) << 8) | (message[position + 1] ?? 0);
      if (end < 0) end = position + 2;
      // A pointer only leads backwards, so this ends.
      if (target >= position) return null;
      position = target;
      continue;
    }
    if (length === 0) return { text: labels.join('.'), end: end < 0 ? position + 1 : end };
    size += length + 1;
    if (length > 63 || size > 254 || position + 1 + length > message.length) return null;
    labels.push(String.fromCharCode(...message.subarray(position + 1, position + 1 + length)));
    position += 1 + length;
  }
}

function writeName(name: string): Uint8Array {
  const labels = name.replace(/\.$/, '').split('.').filter(Boolean);
  const bytes = labels.flatMap((label) => [label.length, ...Array.from(label, (letter) => letter.charCodeAt(0))]);
  return Uint8Array.from([...bytes, 0]);
}

export interface Answer {
  code: number;
  /** Addresses for A and AAAA, and a name for PTR. */
  records?: string[];
  /** How many seconds the client may remember it. */
  ttl?: number;
  reason?: { code: number; text: string };
}

/** Writes an answer. If it is longer than `limit`, it leaves records out and says so. */
export function writeAnswer(query: Query, { code, records = [], ttl = 0, reason }: Answer, limit: number): Uint8Array {
  const parts = records.map((record) => writeRecord(query.type, record, ttl));
  const options = query.edns === null ? new Uint8Array(0) : writeOptions(reason);
  let size = HEADER + query.question.length + options.length;
  let count = 0;
  while (count < parts.length && size + parts[count]!.length <= limit) size += parts[count++]!.length;

  const message = new Uint8Array(size);
  const view = new DataView(message.buffer);
  const isCut = count < parts.length;
  view.setUint16(0, query.id);
  view.setUint16(2, 0x8000 | (query.opcode << 11) | (isCut ? 0x200 : 0) | (query.recursion ? 0x100 : 0) | 0x80 | code);
  view.setUint16(4, 1);
  view.setUint16(6, count);
  view.setUint16(10, options.length ? 1 : 0);
  let position = HEADER;
  for (const part of [query.question, ...parts.slice(0, count), options]) {
    message.set(part, position);
    position += part.length;
  }
  return message;
}

/** The answer to something that could not be read. */
export function writeError(message: Uint8Array, code: number): Uint8Array {
  const answer = new Uint8Array(HEADER);
  answer.set(message.subarray(0, 2));
  answer[2] = 0x80 | (message[2]! & 0x79);
  answer[3] = 0x80 | code;
  return answer;
}

function writeRecord(type: number, value: string, ttl: number): Uint8Array {
  const data = type === TYPE.PTR ? writeName(value) : parseAddress(value)!;
  const record = new Uint8Array(12 + data.length);
  const view = new DataView(record.buffer);
  // The name is the one in the question, right after the header.
  view.setUint16(0, 0xc000 | HEADER);
  view.setUint16(2, type);
  view.setUint16(4, IN);
  view.setUint32(6, ttl);
  view.setUint16(10, data.length);
  record.set(data, 12);
  return record;
}

/** The OPT record, with the reason for an error if there is one. */
function writeOptions(reason: Answer['reason']): Uint8Array {
  const text = new TextEncoder().encode(reason?.text ?? '');
  const option = new Uint8Array(reason ? 6 + text.length : 0);
  if (reason) {
    const view = new DataView(option.buffer);
    view.setUint16(0, EXTENDED_ERROR);
    view.setUint16(2, 2 + text.length);
    view.setUint16(4, reason.code);
    option.set(text, 6);
  }
  const record = new Uint8Array(11 + option.length);
  const view = new DataView(record.buffer);
  view.setUint16(1, TYPE.OPT);
  view.setUint16(3, 4096); // The largest question that we take.
  view.setUint16(9, option.length);
  record.set(option, 11);
  return record;
}

/** Whether an answer is complete, so that it can be passed on over UDP to this client. */
export function shorten(query: Query, answer: Uint8Array, limit: number): Uint8Array {
  if (answer.length <= limit) return answer;
  // Everything after the question is left out. The client then asks again over TCP.
  const cut = writeAnswer({ ...query, edns: null }, { code: answer[3]! & 15 }, limit);
  cut[2]! |= 2;
  return cut;
}

/** How long an answer may be. TCP has the largest limit, so there the client's wish does not count. */
export function limitFor(query: Query, limit: number): number {
  return limit >= 65535 ? limit : Math.min(limit, Math.max(query.edns ?? 0, SMALLEST_LIMIT));
}

/** The address in the name of a lookup in reverse, such as `2.0.18.172.in-addr.arpa`, or null. */
export function reverseAddress(name: string): string | null {
  const [, v4] = /^((?:\d{1,3}\.){3}\d{1,3})\.in-addr\.arpa$/i.exec(name) ?? [];
  if (v4) {
    const bytes = parseAddress(v4);
    return bytes && formatAddress(bytes.reverse());
  }
  const [, v6] = /^((?:[\da-f]\.){31}[\da-f])\.ip6\.arpa$/i.exec(name) ?? [];
  if (!v6) return null;
  const digits = v6.split('.').reverse();
  return formatAddress(Uint8Array.from({ length: 16 }, (_, i) => parseInt(digits[i * 2]! + digits[i * 2 + 1]!, 16)));
}

/** Writes a question, for tests and for programs that ask us directly. */
export function writeQuery(name: string, type: number, { id = 0, edns }: { id?: number; edns?: number } = {}): Uint8Array {
  const question = Uint8Array.from([...writeName(name), type >> 8, type & 255, 0, IN]);
  const options = edns === undefined ? [] : [0, 0, TYPE.OPT, edns >> 8, edns & 255, 0, 0, 0, 0, 0, 0];
  return Uint8Array.from([id >> 8, id & 255, 1, 0, 0, 1, 0, 0, 0, 0, 0, options.length ? 1 : 0, ...question, ...options]);
}

export interface Reply {
  id: number;
  code: number;
  isCut: boolean;
  records: { name: string; type: number; ttl: number; data: string }[];
  /** What the name server says about an error, if it says more than the code. */
  reason?: { code: number; text: string };
}

/** Reads an answer. Throws an error if it is damaged. */
export function readReply(message: Uint8Array): Reply {
  const view = new DataView(message.buffer, message.byteOffset, message.length);
  const records: Reply['records'] = [];
  let reason: Reply['reason'];
  let position = HEADER;
  for (let i = 0; i < view.getUint16(4); i++) position = readName(message, position)!.end + 4;
  // First the records that answer the question, then those of two more sections.
  const answers = view.getUint16(6);
  const count = answers + view.getUint16(8) + view.getUint16(10);
  for (let i = 0; i < count; i++) {
    const name = readName(message, position)!;
    const type = view.getUint16(name.end);
    const start = name.end + 10;
    const length = view.getUint16(name.end + 8);
    position = start + length;
    if (type === TYPE.OPT) reason ??= readReason(message.subarray(start, position));
    if (i >= answers) continue;
    const isAddress = type === TYPE.A || type === TYPE.AAAA;
    const isName = type === TYPE.PTR || type === TYPE.CNAME || type === TYPE.NS;
    const bytes = message.subarray(start, start + length);
    const data = isAddress ? formatAddress(bytes) : isName ? readName(message, start)!.text : String.fromCharCode(...bytes);
    records.push({ name: name.text, type, ttl: view.getUint32(name.end + 4), data });
  }
  const reply = { id: view.getUint16(0), code: message[3]! & 15, isCut: (message[2]! & 2) !== 0, records };
  return reason ? { ...reply, reason } : reply;
}

/** Finds the extended error in the options of an answer. */
function readReason(options: Uint8Array): Reply['reason'] {
  const view = new DataView(options.buffer, options.byteOffset, options.length);
  for (let position = 0; position < options.length; ) {
    const end = position + 4 + view.getUint16(position + 2);
    if (view.getUint16(position) === EXTENDED_ERROR) {
      return { code: view.getUint16(position + 4), text: new TextDecoder().decode(options.subarray(position + 6, end)) };
    }
    position = end;
  }
  return undefined;
}
