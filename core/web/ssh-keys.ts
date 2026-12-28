/**
 * Keys for SSH, in WebCrypto. The engine keeps the private half in its list of logins and gives it to this for each
 * signature, so that no container ever has it. Public keys and signatures are in SSH's own format (RFC 4253, 5656, 8332
 * and 8709). docs/logins.md has the rules for who may have something signed.
 */

type Bytes = Uint8Array<ArrayBuffer>;

/** `secret` is what the engine keeps. Only this file reads it. */
export interface SshKey {
  secret: string;
  /** What `id_ed25519.pub` has in base64. */
  publicKey: Bytes;
  /** What somebody has written behind it, such as `ada@laptop`. */
  comment: string;
}

/** The two that an agent is asked for with RSA. Without one of them, it would be SHA-1, which servers refuse. */
const RSA_SHA2_256 = 2;
const RSA_SHA2_512 = 4;

const ED25519 = 'ssh-ed25519';
const RSA = 'ssh-rsa';
const CURVES = {
  'ecdsa-sha2-nistp256': { crv: 'P-256', size: 32, hash: 'SHA-256' },
  'ecdsa-sha2-nistp384': { crv: 'P-384', size: 48, hash: 'SHA-384' },
  'ecdsa-sha2-nistp521': { crv: 'P-521', size: 66, hash: 'SHA-512' },
} as const;
const RSA_HASHES: Record<string, string> = { 'rsa-sha2-256': 'SHA-256', 'rsa-sha2-512': 'SHA-512' };

const curveOf = (type: string) => (Object.hasOwn(CURVES, type) ? CURVES[type as keyof typeof CURVES] : undefined);

/** What people can do something about. */
export class SshKeyError extends Error {}

export async function newSshKey(): Promise<SshKey> {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  return keyOf(await crypto.subtle.exportKey('jwk', pair.privateKey), '');
}

/** Reads what is in `id_ed25519`, `id_rsa` or `id_ecdsa`. */
export async function readSshKey(text: string): Promise<SshKey> {
  const [, kind, body] = text.match(/-----BEGIN ([A-Z ]*)PRIVATE KEY-----([^]*?)-----END \1PRIVATE KEY-----/) ?? [];
  if (kind === undefined) {
    if (/^\s*(ssh-|ecdsa-|sk-)/.test(text)) throw new SshKeyError('This is the public half. The private one is in the file without ".pub"');
    throw new SshKeyError('This is not a private key as in id_ed25519');
  }
  if (kind === 'ENCRYPTED ' || body!.includes('ENCRYPTED')) throw hasPassphrase();
  const data = fromBase64(body!);
  try {
    if (kind === 'OPENSSH ') return await readOpenSsh(data);
    if (kind === 'RSA ') return await keyOf(await jwkOf(wrapRsa(data), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }), '');
    if (kind === '') return await readPkcs8(data);
  } catch (error) {
    if (error instanceof SshKeyError) throw error;
    throw new SshKeyError('This private key is damaged, or a part of it is missing');
  }
  throw new SshKeyError(`Cauldron cannot read a key of the kind "${kind.trim()}". ssh-keygen -p -f FILE writes it in the usual way`);
}

/** `flags` are those of the agent's protocol. Returns the signature as SSH sends it. */
export async function signWithSshKey(secret: string, data: Bytes, flags: number): Promise<Bytes> {
  const jwk = JSON.parse(secret) as JsonWebKey;
  if (jwk.kty === 'OKP') {
    const key = await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']);
    return joined(text(ED25519), new Uint8Array(await crypto.subtle.sign('Ed25519', key, data)));
  }
  if (jwk.kty === 'RSA') {
    const type = flags & RSA_SHA2_512 ? 'rsa-sha2-512' : flags & RSA_SHA2_256 ? 'rsa-sha2-256' : undefined;
    if (!type) throw new SshKeyError('This program wants a signature with SHA-1, which is not safe any more');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: RSA_HASHES[type]! }, false, ['sign']);
    return joined(text(type), new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, data)));
  }
  const [type, { crv, size, hash }] = Object.entries(CURVES).find(([, { crv }]) => crv === jwk.crv)!;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: crv }, false, ['sign']);
  const both = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash }, key, data));
  return joined(text(type), joined(number(both.subarray(0, size)), number(both.subarray(size))));
}

/** Whether this signature comes from whoever has the private half of `publicKey`. */
export async function isSshSignature(publicKey: Bytes, signature: Bytes, data: Bytes): Promise<boolean> {
  try {
    const key = new Reader(publicKey);
    const signed = new Reader(signature);
    const [type, how, value] = [key.text(), signed.text(), signed.bytes()];
    if (type === ED25519 && how === type) {
      const imported = await crypto.subtle.importKey('raw', key.bytes(), 'Ed25519', false, ['verify']);
      return await crypto.subtle.verify('Ed25519', imported, value, data);
    }
    if (type === RSA) {
      const [e, n] = [key.bytes(), key.bytes()].map((part) => toBase64Url(withoutZeros(part)));
      const imported = await crypto.subtle.importKey('jwk', { kty: 'RSA', n, e }, { name: 'RSASSA-PKCS1-v1_5', hash: RSA_HASHES[how]! }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', imported, value, data);
    }
    const curve = curveOf(type);
    if (!curve || how !== type) return false;
    key.text();
    const imported = await crypto.subtle.importKey('raw', key.bytes(), { name: 'ECDSA', namedCurve: curve.crv }, false, ['verify']);
    const numbers = new Reader(value);
    const both = new Uint8Array(2 * curve.size);
    both.set(padded(numbers.bytes(), curve.size));
    both.set(padded(numbers.bytes(), curve.size), curve.size);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: curve.hash }, imported, both, data);
  } catch {
    // Somebody else has made it, so anything can be wrong with it.
    return false;
  }
}

// --- Private keys --------------------------------------------------------------------------

const hasPassphrase = () =>
  new SshKeyError('This key has a passphrase, and Cauldron cannot ask for it yet. ssh-keygen -p -N "" -f FILE takes it away: do that with a copy');

/** OpenSSH's own format, see PROTOCOL.key there. */
async function readOpenSsh(data: Bytes): Promise<SshKey> {
  const magic = 'openssh-key-v1\0';
  if (new TextDecoder('latin1').decode(data.subarray(0, magic.length)) !== magic) throw new Error('not OpenSSH');
  const all = new Reader(data.subarray(magic.length));
  const [cipher] = [all.text(), all.text(), all.bytes()];
  if (cipher !== 'none') throw hasPassphrase();
  if (all.number() !== 1) throw new SshKeyError('There is more than one key in this file');
  all.bytes();
  const key = new Reader(all.bytes());
  if (key.number() !== key.number()) throw new Error('damaged');
  const type = key.text();
  if (type === ED25519) {
    const [x, both] = [key.bytes(), key.bytes()];
    return keyOf({ kty: 'OKP', crv: 'Ed25519', x: toBase64Url(x), d: toBase64Url(both.subarray(0, 32)) }, key.text());
  }
  if (type === RSA) {
    const [n, e, d, qi, p, q] = Array.from({ length: 6 }, () => withoutZeros(key.bytes())) as [Bytes, Bytes, Bytes, Bytes, Bytes, Bytes];
    // WebCrypto wants these two as well.
    const rest = (prime: Bytes) => fromBigInt(toBigInt(d) % (toBigInt(prime) - 1n));
    const parts = { n, e, d, p, q, dp: rest(p), dq: rest(q), qi };
    return keyOf({ kty: 'RSA', ...Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, toBase64Url(part)])) }, key.text());
  }
  const curve = curveOf(type);
  if (curve) {
    key.text();
    const [point, d] = [key.bytes(), key.bytes()];
    const [x, y] = [point.subarray(1, 1 + curve.size), point.subarray(1 + curve.size)];
    return keyOf({ kty: 'EC', crv: curve.crv, x: toBase64Url(x), y: toBase64Url(y), d: toBase64Url(padded(d, curve.size)) }, key.text());
  }
  if (type.startsWith('sk-')) throw new SshKeyError('This key is in a security key, and Cauldron cannot use one yet');
  throw new SshKeyError(`Cauldron cannot use keys of the kind ${type.replace(/[^\w@.-]/g, '').slice(0, 40)}`);
}

async function readPkcs8(data: Bytes): Promise<SshKey> {
  const curves = Object.values(CURVES).map(({ crv }) => ({ name: 'ECDSA', namedCurve: crv }));
  for (const algorithm of [{ name: 'Ed25519' }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, ...curves]) {
    const jwk = await jwkOf(data, algorithm).catch(() => undefined);
    if (jwk) return keyOf(jwk, '');
  }
  throw new Error('unknown');
}

const jwkOf = async (data: Bytes, algorithm: Parameters<SubtleCrypto['importKey']>[2]): Promise<JsonWebKey> =>
  crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('pkcs8', data, algorithm, true, ['sign']));

/** What `openssl genrsa` has written for a long time only has the numbers. PKCS#8 also says that they are for RSA. */
function wrapRsa(data: Bytes): Bytes {
  const isForRsa = [0x02, 0x01, 0x00, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, concat(new Uint8Array(isForRsa), der(0x04, data)));
}

function der(tag: number, contents: Bytes): Bytes {
  const { length } = contents;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return concat(new Uint8Array([tag, ...size]), contents);
}

/** Tries it as well, because a wrong number would only show at the first server. */
async function keyOf({ kty, crv, n, e, d, p, q, dp, dq, qi, x, y }: JsonWebKey, comment: string): Promise<SshKey> {
  const secret = JSON.stringify({ kty, crv, n, e, d, p, q, dp, dq, qi, x, y });
  const part = (value: string | undefined) => fromBase64(value!.replaceAll('-', '+').replaceAll('_', '/'));
  let publicKey: Bytes;
  if (kty === 'OKP') publicKey = joined(text(ED25519), part(x));
  else if (kty === 'RSA') publicKey = joined(text(RSA), number(part(e)), number(part(n)));
  else {
    const [type] = Object.entries(CURVES).find(([, curve]) => curve.crv === crv)!;
    publicKey = joined(text(type), text(type.slice('ecdsa-sha2-'.length)), concat(new Uint8Array([4]), part(x), part(y)));
  }
  const trial = text('trial');
  if (!(await isSshSignature(publicKey, await signWithSshKey(secret, trial, RSA_SHA2_512), trial))) throw new Error('damaged');
  return { secret, publicKey, comment };
}

// --- SSH's format ----------------------------------------------------------------------------

class Reader {
  readonly #data: Bytes;
  #at = 0;

  constructor(data: Bytes) {
    this.#data = data;
  }

  number(): number {
    const { buffer, byteOffset, byteLength } = this.#data;
    const value = new DataView(buffer, byteOffset, byteLength).getUint32(this.#at);
    this.#at += 4;
    return value;
  }

  bytes(): Bytes {
    const length = this.number();
    if (this.#at + length > this.#data.length) throw new RangeError('It ends too early');
    return this.#data.subarray(this.#at, (this.#at += length));
  }

  text(): string {
    return new TextDecoder().decode(this.bytes());
  }
}

const text = (value: string): Bytes => new TextEncoder().encode(value);

function concat(...parts: Bytes[]): Bytes {
  const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** Each part with its length in front. */
const joined = (...parts: Bytes[]): Bytes =>
  concat(...parts.flatMap((part) => {
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, part.length);
    return [length, part];
  }));

function withoutZeros(bytes: Bytes): Bytes {
  const first = bytes.findIndex((byte) => byte !== 0);
  return first < 0 ? bytes.subarray(bytes.length) : bytes.subarray(first);
}

/** SSH writes a number as short as possible, and with a zero in front if it would look negative otherwise. */
function number(bytes: Bytes): Bytes {
  const short = withoutZeros(bytes);
  return short[0]! >= 128 ? concat(new Uint8Array(1), short) : short;
}

function padded(bytes: Bytes, size: number): Bytes {
  const short = withoutZeros(bytes);
  if (short.length > size) throw new RangeError('This number is too large');
  return concat(new Uint8Array(size - short.length), short);
}

const toBigInt = (bytes: Bytes): bigint => BigInt(`0x${bytes.toHex() || '0'}`);

function fromBigInt(value: bigint): Bytes {
  const digits = value.toString(16);
  return Uint8Array.fromHex(digits.length % 2 ? `0${digits}` : digits);
}

const toBase64Url = (bytes: Bytes): string => bytes.toBase64({ alphabet: 'base64url', omitPadding: true });
const fromBase64 = (value: string): Bytes => Uint8Array.fromBase64(value.replace(/\s/g, ''));
