// `internalBinding('url')`: node_url.cc, with the browser's own URL parser instead of ada. Both follow the standard.

import { codedError } from '../failures.ts';
import { NativeURL } from '../natives.ts';
import { toUnicode } from '../punycode.ts';

const OMITTED = 0xffff_ffff;
const urlComponents = new Uint32Array(9);

/** `ada::scheme::type`. */
const SCHEMES: Record<string, number> = { 'http:': 0, 'https:': 2, 'ws:': 3, 'ftp:': 4, 'wss:': 5, 'file:': 6 };

/** Tells where the parts of an address begin and end, as `ada::url_components` does. */
function publish(url: URL): string {
  const { href, protocol, username, password, hostname, port, pathname } = url;
  const protocolEnd = protocol.length;
  let userEnd = protocolEnd;
  let hostStart = protocolEnd;
  let hostEnd = protocolEnd;
  if (href.startsWith('//', protocolEnd)) {
    userEnd = protocolEnd + 2 + username.length;
    hostStart = password ? userEnd + 1 + password.length : userEnd;
    hostEnd = hostStart + (username || password ? 1 : 0) + hostname.length;
  }
  let pathStart = hostEnd + (port ? 1 + port.length : 0);
  // Without a host, a path that begins with two slashes gets a dot in front of them.
  if (hostEnd === protocolEnd && href.startsWith('/.//', protocolEnd) && pathname.startsWith('//')) pathStart += 2;
  const pathEnd = pathStart + pathname.length;
  const hash = href.indexOf('#', pathEnd);
  urlComponents[0] = protocolEnd;
  urlComponents[1] = userEnd;
  urlComponents[2] = hostStart;
  urlComponents[3] = hostEnd;
  urlComponents[4] = port ? Number(port) : OMITTED;
  urlComponents[5] = pathStart;
  urlComponents[6] = href[pathEnd] === '?' ? pathEnd : OMITTED;
  urlComponents[7] = hash < 0 ? OMITTED : hash;
  urlComponents[8] = SCHEMES[protocol] ?? 1;
  return href;
}

const parseNative = (input: string, base?: string): URL | undefined => {
  try {
    return new NativeURL(input, base);
  } catch {
    return undefined;
  }
};

function invalid(input: string, base: string | undefined): Error {
  const error = codedError(TypeError, 'ERR_INVALID_URL', 'Invalid URL') as Error & { input: string; base?: string };
  error.input = input;
  if (base !== undefined) error.base = base;
  return error;
}

function parse(input: string, base?: string, isStrict = false): string | undefined {
  const url = parseNative(input, base);
  if (url) return publish(url);
  if (isStrict) throw invalid(input, base);
  return undefined;
}

const ESCAPED = /[\0\t\n\r "#%?[\\\]^|~]/g;
const escape = (letter: string): string => `%${letter.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`;

export function fileUrl(path: string, isWindows = false): URL | undefined {
  const plain = isWindows ? path.replaceAll('\\', '/') : path;
  return parseNative(`file://${plain.replace(ESCAPED, escape)}`);
}

function pathToFileURL(path: string, isWindows: boolean, host?: string): string {
  const url = fileUrl(path, isWindows);
  if (!url) throw invalid(path, undefined);
  if (isWindows && host !== undefined) url.hostname = host;
  return publish(url);
}

/** What `update` can change, by the numbers of `updateActions` in lib/internal/url.js. */
const PARTS = ['protocol', 'host', 'hostname', 'port', 'username', 'password', 'pathname', 'search', 'hash'] as const;
const HREF = 9;

function update(href: string, action: number, value: string): string | false {
  const url = parseNative(action === HREF ? value : href);
  if (!url) return false;
  if (action !== HREF) url[PARTS[action]!] = value;
  return publish(url);
}

function format(href: string, hasHash: boolean, isUnicode: boolean, hasSearch: boolean, hasAuth: boolean): string {
  const url = parseNative(href);
  if (!url) return href;
  if (!hasHash) url.hash = '';
  if (!hasSearch) url.search = '';
  if (!hasAuth) {
    url.username = '';
    url.password = '';
  }
  return isUnicode && url.hostname ? url.href.replace(url.hostname, toUnicode(url.hostname)) : url.href;
}

export function domainToASCII(domain: string): string {
  const url = new NativeURL('ws://x');
  url.hostname = domain;
  return url.hostname === 'x' && domain !== 'x' ? '' : url.hostname;
}

export const makeUrl = () => ({
  domainToASCII,
  domainToUnicode: (domain: string) => toUnicode(domainToASCII(domain)),
  format,
  getOrigin(input: string) {
    const url = parseNative(input);
    if (!url) throw codedError(TypeError, 'ERR_INVALID_URL', 'Invalid URL');
    return url.origin;
  },
  parse,
  pathToFileURL,
  update,
  canParse: (input: string, base?: string) => NativeURL.canParse(input, base),
  urlComponents,
});
