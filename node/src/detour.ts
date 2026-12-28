// The way of https while cauldron-bridge is off. Then only the browser can reach other computers. Scry takes a request
// without TLS and makes the real one through the browser, which also checks the certificate of the site. Nothing leaves
// the browser unencrypted. See docs/networking.md.
//
// This stands between a program that thinks it talks to `https://SITE` and Scry, and changes the few lines that differ.

import { decodeLatin1, encode, Encoding } from './text.ts';

/** Where Scry is, for everybody. */
export const SCRY: [address: string, port: number] = ['198.18.0.1', 80];

/** While the bridge is off, the name server answers with an address of 198.18.0.0/15, which stands for the name. */
export const isPlaceholder = (address: string): boolean => /^198\.1[89]\./.test(address) && address !== SCRY[0];

const MOST_HEAD = 256 * 1024;
const NOTHING = new Uint8Array(0);

const needsBridge = (site: string, why: string): Error =>
  Object.assign(new Error(`${why}. The connection to ${site} needs cauldron-bridge, which is off`), { code: 'ERR_NEEDS_BRIDGE' });

/** Collects the lines up to the empty one. What comes after them is not looked at. */
class Head {
  #parts = '';

  add(data: Uint8Array): { lines: string[]; rest: Uint8Array } | undefined {
    const before = this.#parts.length;
    this.#parts += decodeLatin1(data, 0, data.length);
    const end = this.#parts.indexOf('\r\n\r\n', Math.max(before - 3, 0));
    if (end < 0) return undefined;
    const lines = this.#parts.slice(0, end).split('\r\n');
    this.#parts = '';
    return { lines, rest: data.subarray(end + 4 - before) };
  }

  get text(): string {
    return this.#parts;
  }
}

const bytesOfLines = (lines: string[], rest: Uint8Array): Uint8Array => {
  const head = encode(`${lines.join('\r\n')}\r\n\r\n`, Encoding.Latin1);
  const all = new Uint8Array(head.length + rest.length);
  all.set(head);
  all.set(rest, head.length);
  return all;
};

const nameOf = (line: string): string => line.slice(0, line.indexOf(':')).toLowerCase();

export class Detour {
  readonly #host: string;
  readonly #port: number;
  #request: Head | undefined = new Head();
  #response: Head | undefined = new Head();

  /** `host` is the name that the certificate has to be for. The browser asks this one and no other. */
  constructor(host: string, port: number) {
    this.#host = host;
    this.#port = port;
  }

  /** What Scry gets instead of this. Throws if a browser cannot do such a thing. */
  toScry(data: Uint8Array): Uint8Array {
    const head = this.#request;
    if (!head) return data;
    const found = head.add(data);
    if (!found) {
      if (!/^[A-Z-]*( |$)/.test(head.text) || head.text.length > MOST_HEAD) throw this.#refusal('This is not a request with HTTP/1.1');
      return NOTHING;
    }
    this.#request = undefined;
    const [first, ...fields] = found.lines as [string, ...string[]];
    const [, method, path] = /^([A-Z-]+) (\/[^ ]*) HTTP\/1\.[01]$/.exec(first) ?? [];
    if (!method) throw this.#refusal('This is not a request with HTTP/1.1');
    if (fields.some((line) => nameOf(line) === 'upgrade')) throw this.#refusal('The browser cannot change the protocol of a connection');
    for (const line of fields) this.#checkHost(line);
    // With one request for each connection, nobody has to know where its body ends.
    const kept = fields.filter((line) => !['host', 'connection', 'keep-alive'].includes(nameOf(line)));
    return bytesOfLines([`${method} /https/${this.#host}:${this.#port}${path} HTTP/1.1`, 'Host: scry', 'Connection: close', ...kept], found.rest);
  }

  /** The browser takes one name for the address, the certificate and the request. */
  #checkHost(line: string): void {
    if (nameOf(line) !== 'host') return;
    const [host, port = '443'] = line.slice(5).trim().toLowerCase().split(':');
    if (host !== this.#host.toLowerCase() || Number(port) !== this.#port) throw this.#refusal(`The request is for another host, ${host}:${port}`);
  }

  #refusal(why: string): Error {
    return needsBridge(`${this.#host}:${this.#port}`, why);
  }

  /** What the program gets instead of this. */
  fromScry(data: Uint8Array): Uint8Array {
    const head = this.#response;
    if (!head) return data;
    const found = head.add(data);
    if (!found) return head.text.length > MOST_HEAD ? this.rest() : NOTHING;
    // After `100 Continue` comes the real answer.
    if (/^HTTP\/1\.1 1/.test(found.lines[0]!)) {
      const next = this.fromScry(found.rest);
      return bytesOfLines(found.lines, next);
    }
    this.#response = undefined;
    // Scry leads redirects to itself: http://scry/https/HOST/PATH.
    return bytesOfLines(found.lines.map((line) => (nameOf(line) === 'location' ? line.replace(/^(location:\s*)http:\/\/scry\/(https?)\//i, '$1$2://') : line)), found.rest);
  }

  /** The other side is gone, in the middle of its first lines. */
  rest(): Uint8Array {
    const text = this.#response?.text ?? '';
    this.#response = undefined;
    return encode(text, Encoding.Latin1);
  }
}
