// Certificates: `X509Certificate` and the older plain objects. crypto_x509.cc in Node.

import { parseIPv4, parseIPv6 } from '../addresses.ts';
import { description } from '../environment.ts';
import { codedError } from '../failures.ts';
import {
  alone, asLatin1, asUtf8, call, constantText, cryptoError, forgetErrors, openssl, Owner, takeBytes, takeError, takeParts, takeText,
  withBytes, withText,
} from '../openssl.ts';
import { bytesOf, encode } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { Key, keyOf, makeHandle, type KeyObjectHandle } from './keys.ts';

const owner = new Owner('X509_free');

const failed = (text = 'Operation failed'): Error => codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', text);

const text = (bio: number): string | undefined => forgetErrors(() => takeText(bio));

/** The names of a certificate if they are broken. No host has this one, and it is not the same as having no names. */
const MALFORMED = 'DNS:';

function names(cert: number): string | undefined {
  const { run } = openssl();
  return run.cert_has_names(cert) ? text(run.cert_names(cert)) ?? MALFORMED : undefined;
}

/** All parts of a name. If one is there several times, its value is a list. */
function nameObject(cert: number, isIssuer: number): Record<string, unknown> {
  const parts = takeParts(openssl().run.cert_name_parts(cert, isIssuer));
  if (!parts) throw failed('Failed to convert X509 name to UTF-8');
  const result = Object.create(null) as Record<string, unknown>;
  for (let at = 0; at < parts.length; at += 2) {
    const [key, value] = [asUtf8(parts[at]!), parts[at + 1]];
    if (!value) continue;
    const known = result[key];
    if (Array.isArray(known)) known.push(asUtf8(value));
    else result[key] = key in result ? [known, asUtf8(value)] : asUtf8(value);
  }
  return result;
}

function fingerprint(cert: number, digest: string): string | undefined {
  const bytes = takeBytes(withText(digest, (name) => openssl().run.cert_fingerprint(cert, name)));
  return bytes && Array.from(bytes, (byte) => byte.toString(16).toUpperCase().padStart(2, '0')).join(':');
}

const usages = (cert: number): string[] | undefined => takeParts(openssl().run.cert_usages(cert))?.map((part) => asLatin1(part!));

function der(cert: number): Uint8Array | undefined {
  const bytes = takeBytes(openssl().run.cert_der(cert));
  return bytes && asBuffer(bytes);
}

/** What the key says about itself, in the fields of the older object. */
function keyFields(cert: number): Record<string, unknown> {
  return forgetErrors(() => {
    const { run } = openssl();
    const kind = String.fromCharCode(run.cert_key_kind(cert));
    const parts = kind === 'R' || kind === 'E' ? takeParts(run.cert_key_parts(cert)) : undefined;
    if (!parts) return {};
    const bits = run.cert_key_bits(cert);
    if (kind === 'R') return { modulus: asLatin1(parts[0]!), exponent: asLatin1(parts[1]!), pubkey: asBuffer(parts[2]!), bits };
    const [point, name, nist] = parts;
    return { pubkey: asBuffer(point!), bits, asn1Curve: name && asLatin1(name), nistCurve: nist && asLatin1(nist) };
  });
}

/** `X509ToObject`. The order of the fields is Node's. */
export function toObject(cert: number): Record<string, unknown> {
  const { run } = openssl();
  const key = keyFields(cert);
  return {
    subject: nameObject(cert, 0),
    issuer: nameObject(cert, 1),
    subjectaltname: names(cert),
    infoAccess: text(run.cert_access(cert)),
    ca: run.cert_is_ca(cert) !== 0,
    modulus: key.modulus,
    exponent: key.exponent,
    pubkey: key.pubkey,
    bits: key.bits,
    valid_from: text(run.cert_time(cert, 0)),
    valid_to: text(run.cert_time(cert, 1)),
    fingerprint: fingerprint(cert, 'sha1'),
    fingerprint256: fingerprint(cert, 'sha256'),
    fingerprint512: fingerprint(cert, 'sha512'),
    ext_key_usage: usages(cert),
    serialNumber: text(run.cert_serial(cert)),
    raw: der(cert),
    asn1Curve: key.asn1Curve,
    nistCurve: key.nistCurve,
  };
}

/** Reads a certificate in either form. The caller owns it. */
function parse(data: ArrayBufferView): number {
  const cert = withBytes(bytesOf(data), (at, size) => openssl().run.cert_parse(at, size));
  // The first error is that of PEM, and those after it are not for this.
  const error = cert ? 0 : takeError();
  openssl().run.ERR_clear_error();
  if (!cert) throw cryptoError(error);
  return cert;
}

/** Asks OpenSSL whether a certificate is for somebody. */
function matched(given: string, act: () => number): string | undefined {
  const { run } = openssl();
  const result = act();
  if (result === 1) return given;
  if (result === 0) return undefined;
  run.ERR_clear_error();
  if (result === -2) throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', 'Invalid name');
  throw failed();
}

export class NativeX509Certificate {
  /** Where it is in the memory of OpenSSL. It owns one reference. */
  readonly #cert: number;
  readonly #issuer: NativeX509Certificate | undefined;

  static is(value: object): value is NativeX509Certificate {
    return #cert in value;
  }

  constructor(value: unknown, issuer?: NativeX509Certificate) {
    if (typeof value === 'number') {
      this.#cert = value;
      this.#issuer = issuer;
    } else if (ArrayBuffer.isView(value)) {
      this.#cert = parse(value);
    } else if (typeof value === 'object' && value !== null && NativeX509Certificate.is(value)) {
      this.#cert = value.#cert;
      this.#issuer = value.#issuer;
      openssl().run.X509_up_ref(this.#cert);
    } else {
      throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'value must be an X509CertificateHandle or BufferSource');
    }
    owner.own(this, this.#cert);
  }

  subject(): unknown { return text(openssl().run.cert_name(this.#cert, 0)); }
  issuer(): unknown { return text(openssl().run.cert_name(this.#cert, 1)); }
  subjectAltName(): unknown {
    const all = names(this.#cert);
    if (all === MALFORMED) throw failed('Failed to format subject alternative name');
    return all;
  }
  infoAccess(): unknown { return text(openssl().run.cert_access(this.#cert)); }
  validFrom(): unknown { return text(openssl().run.cert_time(this.#cert, 0)); }
  validTo(): unknown { return text(openssl().run.cert_time(this.#cert, 1)); }
  validFromDate(): Date { return new Date(openssl().run.cert_seconds(this.#cert, 0) * 1000); }
  validToDate(): Date { return new Date(openssl().run.cert_seconds(this.#cert, 1) * 1000); }
  signatureAlgorithm(): unknown { return constantText(openssl().run.cert_algorithm(this.#cert)); }
  signatureAlgorithmOid(): unknown { return text(openssl().run.cert_algorithm_number(this.#cert)); }
  fingerprint(): unknown { return fingerprint(this.#cert, 'sha1'); }
  fingerprint256(): unknown { return fingerprint(this.#cert, 'sha256'); }
  fingerprint512(): unknown { return fingerprint(this.#cert, 'sha512'); }
  keyUsage(): unknown { return usages(this.#cert); }
  serialNumber(): unknown { return text(openssl().run.cert_serial(this.#cert)); }
  pem(): unknown { return text(openssl().run.cert_pem(this.#cert)); }
  raw(): unknown { return der(this.#cert); }
  publicKey(): KeyObjectHandle {
    return alone(() => {
      const key = call('cert_key', this.#cert);
      if (!key) throw cryptoError(takeError());
      return makeHandle({ type: description.bindings.crypto.kKeyTypePublic, key: new Key(key) });
    });
  }
  checkCA(): boolean { return openssl().run.cert_is_ca(this.#cert) !== 0; }
  checkPrivateKey(key: KeyObjectHandle): boolean { return alone(() => call('cert_has_key', this.#cert, keyOf(key).address) !== 0); }
  verify(key: KeyObjectHandle): boolean { return alone(() => call('cert_is_signed_by', this.#cert, keyOf(key).address) !== 0); }
  toLegacy(): unknown { return toObject(this.#cert); }
  getIssuerCert(): unknown { return this.#issuer; }

  checkIssued(other: NativeX509Certificate): boolean {
    return forgetErrors(() => openssl().run.cert_is_issued_by(this.#cert, other.#cert) !== 0);
  }

  checkHost(name: string, flags: number): string | undefined {
    const { run } = openssl();
    const found = withBytes(encode(name), (at, size) => matched(name, () => run.cert_check_host(this.#cert, at, size, flags)));
    return found && (constantText(run.cert_matched_host()) ?? found);
  }

  checkEmail(name: string, flags: number): string | undefined {
    return withBytes(encode(name), (at, size) => matched(name, () => openssl().run.X509_check_email(this.#cert, at, size, flags)));
  }

  checkIP(name: string, flags: number): string | undefined {
    const address = name.includes('\0') || name.includes('%') ? undefined : parseIPv4(name) ?? parseIPv6(name);
    if (!address) return matched(name, () => -2);
    return withBytes(address, (at, size) => matched(name, () => openssl().run.X509_check_ip(this.#cert, at, size, flags)));
  }
}

export const certificateBinding = {
  createX509CertificateClass: (extend: (Native: unknown) => unknown[]) => extend(NativeX509Certificate),
  isX509Certificate: (value: unknown) => typeof value === 'object' && value !== null && NativeX509Certificate.is(value),
  parseX509: (data: ArrayBufferView) => new NativeX509Certificate(parse(data)),
};
