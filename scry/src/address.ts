// Static checks for private, link-local, loopback, and reserved addresses.
// This is the first line of defense before Chrome opens a socket. Chrome's
// `targetAddressSpace: 'public'` provides the second line of defense for hostnames
// that resolve via DNS or /etc/hosts to non-public IPs.

export interface AddressPolicy {
  /** Allow all local/private/loopback targets (off by default). */
  allowAllLocal?: boolean;
  /** Specific lowercase hostnames (e.g. 'git-local.test') or host:port explicitly allowed. */
  allowLocalHosts?: ReadonlySet<string>;
}

const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

/** Returns true if the URL's host is explicitly allowed by policy. */
export function isExplicitlyAllowedLocal(url: URL, policy?: AddressPolicy): boolean {
  if (!policy) return false;
  if (policy.allowAllLocal) return true;
  if (!policy.allowLocalHosts || policy.allowLocalHosts.size === 0) return false;
  const host = url.host.toLowerCase();
  const hostname = stripBrackets(url.hostname.toLowerCase());
  return policy.allowLocalHosts.has(host) || policy.allowLocalHosts.has(hostname);
}

/**
 * Checks whether a URL's hostname is statically known to be private, link-local,
 * loopback, or otherwise non-public. Returns a short reason string if blocked,
 * or undefined if it passes static checks.
 */
export function checkStaticAddress(url: URL, policy?: AddressPolicy): string | undefined {
  if (isExplicitlyAllowedLocal(url, policy)) return undefined;

  const rawHost = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!rawHost) return 'empty hostname';

  if (LOCAL_HOSTNAMES.has(rawHost) || rawHost.endsWith('.localhost')) {
    return 'loopback hostname';
  }

  // IPv6 literal (URL.hostname keeps brackets like "[::1]")
  if (rawHost.startsWith('[') && rawHost.endsWith(']')) {
    const ipv6 = rawHost.slice(1, -1);
    return classifyIpv6(ipv6);
  }

  // WHATWG URL already canonicalizes dotted-quad, short IPv4 (127.1), hex (0x7f.1),
  // octal (0177.0.0.1), and decimal integer (2130706433) into canonical a.b.c.d.
  const ipv4 = parseIpv4(rawHost);
  if (ipv4 !== undefined) {
    return classifyIpv4(ipv4);
  }

  return undefined;
}

/**
 * Checks a raw IP string (such as `details.ip` from `chrome.webRequest`) for
 * non-public address ranges.
 */
export function isNonPublicIp(ip: string): boolean {
  const cleaned = stripBrackets(ip.trim().toLowerCase());
  if (!cleaned) return false;
  const ipv4 = parseIpv4(cleaned);
  if (ipv4 !== undefined) return classifyIpv4(ipv4) !== undefined;
  return classifyIpv6(cleaned) !== undefined;
}

function stripBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function parseIpv4(host: string): number | undefined {
  const parts = host.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inCidr4(ip: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

function ipv4Num(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function classifyIpv4(ip: number): string | undefined {
  if (inCidr4(ip, ipv4Num(127, 0, 0, 0), 8)) return 'loopback address';
  if (inCidr4(ip, ipv4Num(10, 0, 0, 0), 8)) return 'private address';
  if (inCidr4(ip, ipv4Num(172, 16, 0, 0), 12)) return 'private address';
  if (inCidr4(ip, ipv4Num(192, 168, 0, 0), 16)) return 'private address';
  if (inCidr4(ip, ipv4Num(169, 254, 0, 0), 16)) return 'link-local address';
  if (inCidr4(ip, ipv4Num(0, 0, 0, 0), 8)) return 'unspecified/local address';
  if (inCidr4(ip, ipv4Num(100, 64, 0, 0), 10)) return 'carrier-grade NAT address';
  if (inCidr4(ip, ipv4Num(192, 0, 0, 0), 24)) return 'reserved address';
  if (inCidr4(ip, ipv4Num(192, 0, 2, 0), 24)) return 'documentation address';
  if (inCidr4(ip, ipv4Num(198, 18, 0, 0), 15)) return 'benchmarking address';
  if (inCidr4(ip, ipv4Num(198, 51, 100, 0), 24)) return 'documentation address';
  if (inCidr4(ip, ipv4Num(203, 0, 113, 0), 24)) return 'documentation address';
  if (inCidr4(ip, ipv4Num(224, 0, 0, 0), 4)) return 'multicast address';
  if (inCidr4(ip, ipv4Num(240, 0, 0, 0), 4)) return 'reserved address';
  return undefined;
}

function parseIpv6Bytes(raw: string): Uint8Array | undefined {
  // Strip optional zone ID (e.g. fe80::1%eth0)
  const zoneIdx = raw.indexOf('%');
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  let work = addr;
  const lastColon = work.lastIndexOf(':');
  if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4(work.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return undefined;

  const parseGroups = (s: string): number[] | undefined => {
    if (!s) return [];
    const parts = s.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return undefined;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  const left = parseGroups(halves[0] ?? '');
  const right = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (!left || !right) return undefined;

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 1) return undefined;

  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  if (groups.length !== 8) return undefined;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!;
    bytes[i * 2] = (g >>> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  }
  return bytes;
}

function classifyIpv6(raw: string): string | undefined {
  const b = parseIpv6Bytes(raw);
  if (!b) return 'invalid IPv6 address';

  // ::/128 (unspecified)
  if (b.every((v) => v === 0)) return 'unspecified IPv6 address';
  // ::1/128 (loopback)
  if (b.slice(0, 15).every((v) => v === 0) && b[15] === 1) return 'loopback address';

  // ::ffff:0:0/96 (IPv4-mapped IPv6) and 64:ff9b::/96 (NAT64)
  const isV4Mapped =
    b.slice(0, 10).every((v) => v === 0) && b[10] === 0xff && b[11] === 0xff;
  const isNat64 =
    b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
    b.slice(4, 12).every((v) => v === 0);
  if (isV4Mapped || isNat64) {
    const v4 = ipv4Num(b[12]!, b[13]!, b[14]!, b[15]!);
    return classifyIpv4(v4);
  }

  // fc00::/7 (unique local)
  if ((b[0]! & 0xfe) === 0xfc) return 'private IPv6 address';
  // fe80::/10 (link-local)
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return 'link-local IPv6 address';
  // fec0::/10 (deprecated site-local)
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return 'site-local IPv6 address';
  // ff00::/8 (multicast)
  if (b[0] === 0xff) return 'multicast IPv6 address';
  // 2001:db8::/32 (documentation)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) {
    return 'documentation IPv6 address';
  }
  // 3fff::/20 (documentation)
  if (b[0] === 0x3f && b[1] === 0xff && (b[2]! & 0xf0) === 0x00) {
    return 'documentation IPv6 address';
  }

  return undefined;
}
