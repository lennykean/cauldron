// OpenSSL, see native/openssl.c, keys.c and crypto.c. A program pays for it when it opens the first connection with TLS,
// looks at a certificate or uses a key.

import code from '../dist/native/openssl.wasm';
import { Library } from './c-library.ts';
import { date, fillRandom } from './natives.ts';
import { decodeLatin1, decodeUtf8, encode } from './text.ts';

/** What happens to a connection while OpenSSL works on it. Whoever answers may not throw, see `attempt` in tls_wrap.ts. */
export interface Connection {
  onHandshake(isDone: boolean): void;
  /** Says whether to go on: 1, not yet: 0, or not at all: -1. */
  onHello(serverName: string, sessionId: Uint8Array, hasTicket: boolean): number;
  /** Says whether to go on: 1, or not yet: -1. */
  onCertificate(serverName: string | undefined, wantsStatus: boolean): number;
  onSession(session: number): void;
  /** Returns a session that OpenSSL has to free, or 0. */
  onResume(): number;
  /** Returns the place of a protocol in the list, -1 for none, and -2 to give up. */
  onProtocol(list: number, size: number): number;
  onStatus(): number;
  onSecretLine(line: string): void;
  onServerKey(identity: number, most: number): Uint8Array | undefined;
  onClientKey(hint: number, most: number, mostIdentity: number): { key: Uint8Array; identity: Uint8Array } | undefined;
}

/** Whose turn it is. Connections can be nested, because each of them can call the program. */
let running: Connection | undefined;

/** Calls OpenSSL for one connection. */
export function withConnection<T>(connection: Connection, act: () => T): T {
  const outer = running;
  running = connection;
  try {
    return act();
  } finally {
    running = outer;
  }
}

/** The browser fills no more than this at a time. */
const MOST_RANDOM = 65_536;

const imports = {
  now: () => date(),
  /** The only source of random numbers. If it fails, whatever needs them ends with that error. */
  random(address: number, size: number) {
    const bytes = library.bytes.subarray(address >>> 0, (address >>> 0) + size) as Uint8Array<ArrayBuffer>;
    for (let at = 0; at < size; at += MOST_RANDOM) fillRandom(bytes.subarray(at, at + MOST_RANDOM));
  },
  handshake: (isDone: number) => running!.onHandshake(isDone !== 0),
  hello: (name: number, nameSize: number, session: number, sessionSize: number, hasTicket: number) =>
    running!.onHello(decodeLatin1(library.bytes, name, name + nameSize), library.bytes.slice(session, session + sessionSize), hasTicket !== 0),
  certificate: (name: number, wantsStatus: number) =>
    running!.onCertificate(name ? library.textAt(name) : undefined, wantsStatus !== 0),
  session: (session: number) => running!.onSession(session),
  resume: () => running!.onResume(),
  protocol: (list: number, size: number) => running!.onProtocol(list, size),
  status: () => running!.onStatus(),
  secret_line: (line: number) => running!.onSecretLine(library.textAt(line)),
  server_key(identity: number, to: number, most: number) {
    const key = running!.onServerKey(identity, most);
    if (!key || key.length > most) return 0;
    library.bytes.set(key, to);
    return key.length;
  },
  client_key(hint: number, toIdentity: number, mostIdentity: number, to: number, most: number) {
    const answer = running!.onClientKey(hint, most, mostIdentity);
    if (!answer || answer.key.length > most || answer.identity.length > mostIdentity) return 0;
    library.bytes.set(answer.identity, toIdentity);
    if (answer.identity.length < mostIdentity) library.bytes[toIdentity + answer.identity.length] = 0;
    library.bytes.set(answer.key, to);
    return answer.key.length;
  },
};

type Name =
  | 'BIO_free' | 'ERR_clear_error' | 'ERR_get_error' | 'ERR_peek_error' | 'ERR_peek_last_error' | 'ERR_set_mark' | 'ERR_pop_to_mark' | 'ERR_error_string_n'
  | 'ERR_lib_error_string' | 'ERR_reason_error_string' | 'SSL_SESSION_free' | 'SSL_export_keying_material' | 'SSL_free' | 'SSL_get_error'
  | 'SSL_get_session' | 'SSL_get_version' | 'SSL_get_servername' | 'SSL_is_init_finished' | 'SSL_read' | 'SSL_renegotiate'
  | 'SSL_session_reused' | 'SSL_set_alpn_protos' | 'SSL_set_session' | 'SSL_set_session_id_context' | 'SSL_shutdown'
  | 'SSL_use_psk_identity_hint' | 'SSL_write' | 'SSL_get0_group_name' | 'SSL_get_certificate' | 'X509_STORE_free' | 'X509_STORE_new'
  | 'X509_STORE_set_flags' | 'X509_check_email' | 'X509_check_ip' | 'X509_free' | 'X509_up_ref' | 'X509_verify_cert_error_string'
  | 'start' | 'error_library' | 'error_reason' | 'error_place' | 'bio_size' | 'bio_data'
  | 'cert_parse' | 'cert_pem' | 'cert_der' | 'cert_name' | 'cert_name_parts' | 'cert_has_names' | 'cert_names' | 'cert_access' | 'cert_time'
  | 'cert_seconds' | 'cert_algorithm' | 'cert_algorithm_number' | 'cert_serial' | 'cert_usages' | 'cert_fingerprint' | 'cert_is_ca'
  | 'cert_is_issued_by' | 'cert_check_host' | 'cert_matched_host' | 'cert_key_kind' | 'cert_key_parts' | 'cert_key_bits' | 'certs_split'
  | 'root_count' | 'root_text' | 'store_add' | 'store_add_roots' | 'store_with_lists'
  | 'context_new' | 'context_free' | 'context_cert' | 'context_ticket' | 'context_has_cert' | 'context_set_cert' | 'context_set_key'
  | 'context_set_store' | 'context_store' | 'context_add_ca' | 'context_add_crl' | 'context_set_pfx' | 'context_set_ciphers'
  | 'context_set_suites' | 'context_set_signatures' | 'context_set_groups' | 'context_set_options' | 'context_set_version'
  | 'context_version' | 'context_set_session_id' | 'context_set_timeout' | 'context_tell_secrets' | 'context_set_dh'
  | 'tls_new' | 'tls_receive' | 'tls_pending' | 'tls_send' | 'tls_set_verify' | 'tls_asks' | 'tls_no_tickets' | 'tls_set_most'
  | 'tls_set_name' | 'tls_choose_protocol' | 'tls_common_protocol' | 'tls_protocol' | 'tls_use_keys' | 'tls_verdict' | 'tls_peer_cert'
  | 'tls_find_issuer' | 'tls_cipher' | 'tls_shared_key' | 'session_bytes' | 'session_id' | 'session_parse' | 'tls_ticket' | 'tls_finished'
  | 'tls_signatures' | 'tls_status' | 'tls_set_status' | 'tls_ask_status' | 'tls_use_cert' | 'tls_use_store' | 'tls_use_client_names'
  | 'tls_store' | 'tls_ciphers'
  | 'EVP_PKEY_free' | 'EVP_PKEY_eq' | 'EVP_PKEY_get_bits' | 'EVP_CIPHER_CTX_new' | 'EVP_CIPHER_CTX_free' | 'EVP_CIPHER_CTX_ctrl'
  | 'EVP_CIPHER_CTX_set_flags' | 'EVP_CIPHER_CTX_set_key_length' | 'EVP_CIPHER_CTX_set_padding' | 'EVP_CipherInit_ex' | 'EVP_CipherUpdate'
  | 'EVP_CipherFinal_ex' | 'EVP_CIPHER_get_mode' | 'EVP_CIPHER_get_nid' | 'EVP_CIPHER_get_key_length' | 'EVP_CIPHER_get_iv_length'
  | 'EVP_CIPHER_get_block_size' | 'EVP_MD_CTX_free' | 'EVP_DigestUpdate'
  | 'cert_key' | 'cert_has_key' | 'cert_is_signed_by'
  | 'key_kind' | 'key_is_private_pkcs1' | 'key_parse_private' | 'key_wants_password' | 'key_parse_public' | 'key_from_raw' | 'key_from_rsa'
  | 'key_from_ec' | 'key_check' | 'key_number' | 'key_text' | 'key_curve' | 'key_point' | 'key_raw' | 'key_pss' | 'key_write_private'
  | 'key_write_ec' | 'key_write_public' | 'key_generate' | 'key_generate_rsa' | 'key_generate_ec' | 'key_generate_dsa' | 'key_generate_dh'
  | 'curve_find' | 'curve_name' | 'curve_exists' | 'curve_convert' | 'curve_public' | 'curve_size' | 'curve_width'
  | 'digest_size' | 'digest_block' | 'digest_new' | 'digest_end' | 'sign' | 'sign_step' | 'sign_hash' | 'sign_takes_context' | 'sign_half'
  | 'sign_split' | 'sign_join' | 'verify' | 'verify_hash' | 'cipher_find' | 'cipher_for_key' | 'cipher_name' | 'cipher_is_cts' | 'cipher_set'
  | 'rsa_use' | 'derive' | 'dh_group' | 'dh_from_bits' | 'dh_from_prime' | 'dh_check' | 'dh_generate' | 'dh_check_other' | 'dh_secret' | 'hkdf' | 'pbkdf2'
  | 'scrypt' | 'prime_check_wishes' | 'prime_new' | 'prime_check';

let library: Library<Name>;

export function openssl(): Library<Name> {
  if (library) return library;
  // Before anything else: without random numbers of the browser, there is no TLS.
  fillRandom(new Uint8Array(1));
  library = new Library<Name>(code, { openssl: imports });
  if (library.run.start() !== 1) throw new Error('OpenSSL does not start');
  return library;
}

// --- Going in and out ----------------------------------------------------------------------------------------------

/** Makes a call with bytes that are only there during the call. */
export function withBytes<T>(data: Uint8Array, act: (address: number, size: number) => T): T {
  const address = openssl().keep(data);
  try {
    return act(address, data.length);
  } finally {
    // It may have been a key.
    library.bytes.fill(0, address, address + data.length);
    library.run.free(address);
  }
}

/** The same with a text that ends with a zero. */
export const withText = <T>(text: string, act: (address: number) => T): T => withBytes(encode(`${text}\0`), act);

/** Bytes that are not there. For a text, that is `undefined`. */
export const NOTHING = new Uint8Array(0);

/**
 * Calls a function with numbers, texts and bytes. Texts and bytes are only there during the call. A text becomes its
 * address, and bytes become their address and their size.
 */
export function call(name: Name, ...inputs: (number | string | Uint8Array | undefined)[]): number {
  const { run } = openssl();
  const blocks: [address: number, size: number][] = [];
  const keep = (bytes: Uint8Array): number => {
    const address = library.keep(bytes);
    blocks.push([address, bytes.length]);
    return address;
  };
  try {
    return run[name](...inputs.flatMap((input) => {
      if (typeof input === 'string') return keep(encode(`${input}\0`));
      if (typeof input === 'object') return [keep(input), input.length];
      return input ?? 0;
    }));
  } finally {
    for (const [address, size] of blocks) {
      // It may have been a key.
      library.bytes.fill(0, address, address + size);
      run.free(address);
    }
  }
}

/** Takes what a function has written, and frees it. */
export function takeBytes(bio: number): Uint8Array<ArrayBuffer> | undefined {
  if (!bio) return undefined;
  const at = library.run.bio_data(bio) >>> 0;
  const bytes = library.bytes.slice(at, at + library.run.bio_size(bio)) as Uint8Array<ArrayBuffer>;
  library.run.BIO_free(bio);
  return bytes;
}

export function takeText(bio: number): string | undefined {
  const bytes = takeBytes(bio);
  return bytes && decodeUtf8(bytes, 0, bytes.length);
}

/** The parts of a list, see `add` in openssl.c. */
export function takeParts(bio: number): (Uint8Array<ArrayBuffer> | undefined)[] | undefined {
  const bytes = takeBytes(bio);
  if (!bytes) return undefined;
  const view = new DataView(bytes.buffer);
  const parts: (Uint8Array<ArrayBuffer> | undefined)[] = [];
  for (let at = 0; at < bytes.length;) {
    const size = view.getInt32(at, true);
    parts.push(size < 0 ? undefined : bytes.slice(at + 4, at + 4 + size));
    at += 4 + Math.max(size, 0);
  }
  return parts;
}

export const asLatin1 = (bytes: Uint8Array): string => decodeLatin1(bytes, 0, bytes.length);
export const asUtf8 = (bytes: Uint8Array): string => decodeUtf8(bytes, 0, bytes.length);
/** A text that belongs to OpenSSL. */
export const constantText = (address: number): string | undefined => (address ? library.textAt(address) : undefined);

// --- Errors -----------------------------------------------------------------------------------------------------------

/** Numbers of `ERR_LIB_...` with the names that `Decorate` in crypto_util.cc puts into a code. */
const PARTS: Record<number, string> = {
  2: 'SYS', 3: 'BN', 4: 'RSA', 5: 'DH', 6: 'EVP', 7: 'BUF', 8: 'OBJ', 9: 'PEM', 10: 'DSA', 11: 'X509', 13: 'ASN1', 14: 'CONF', 15: 'CRYPTO',
  16: 'EC', 20: 'SSL', 32: 'BIO', 33: 'PKCS7', 34: 'X509V3', 35: 'PKCS12', 36: 'RAND', 37: 'DSO', 38: 'ENGINE', 39: 'OCSP', 40: 'UI',
  41: 'COMP', 42: 'ECDSA', 43: 'ECDH', 44: 'OSSL_STORE', 45: 'FIPS', 46: 'CMS', 47: 'TS', 48: 'HMAC', 50: 'CT', 51: 'ASYNC', 52: 'KDF',
  53: 'SM2', 128: 'USER',
};

export function errorLine(error: number): string {
  const most = 256;
  const at = library.allocate(most);
  library.run.ERR_error_string_n(error, at, most);
  const text = library.textAt(at);
  library.run.free(at);
  return text;
}

export const takeError = (): number => library.run.ERR_get_error() >>> 0;
export const reasonOf = (error: number): string | undefined => constantText(library.run.ERR_reason_error_string(error));
const libraryOf = (error: number): string | undefined => constantText(library.run.ERR_lib_error_string(error));
const asName = (reason: string): string => reason.replaceAll(' ', '_').toUpperCase();

type Fields = Error & Record<string, unknown>;

/** `ThrowCryptoError`: an error as Node makes it from what OpenSSL has noted. The notes are gone afterwards. */
export function cryptoError(error: number, otherwise?: string): Error {
  const made = new Error(error || otherwise === undefined ? errorLine(error).slice(0, 127) : otherwise) as Fields;
  const others: string[] = [];
  for (let next = takeError(); next; next = takeError()) others.unshift(errorLine(next));
  if (others.length) made.opensslErrorStack = others;
  if (!error) return made;
  const [part, reason] = [libraryOf(error), reasonOf(error)];
  if (part !== undefined) made.library = part;
  if (reason === undefined) return made;
  made.reason = reason;
  const name = PARTS[library.run.error_library(error)];
  made.code = `ERR_${name === 'SSL' ? '' : 'OSSL_'}${name === undefined ? '' : `${name}_`}${asName(reason)}`;
  return made;
}

/** How a job says what has happened: without a code, and with a text of Node's if OpenSSL has noted nothing. */
export function jobError(otherwise: string): Error {
  const error = takeError();
  const made = new Error(error ? errorLine(error) : otherwise) as Fields;
  const others: string[] = [];
  for (let next = takeError(); next; next = takeError()) others.unshift(errorLine(next));
  if (others.length) made.opensslErrorStack = others;
  return made;
}

/** What has happened, with the place in OpenSSL's source: `GetBIOError`. */
export const errorPlace = (): string => asLatin1(takeBytes(library.run.error_place())!);

/** The error of a connection, see `ClearOut` in crypto_tls.cc. */
export function connectionError(): Error {
  const error = library.run.ERR_peek_error() >>> 0;
  const made = new Error(errorPlace()) as Fields;
  const [part, reason] = [libraryOf(error), reasonOf(error)];
  if (part !== undefined) made.library = part;
  if (reason !== undefined) {
    made.reason = reason;
    made.code = `ERR_SSL_${asName(reason)}`;
  }
  return made;
}

/** Afterwards, OpenSSL has no more notes about errors than before. */
export function forgetErrors<T>(act: () => T): T {
  const { run } = openssl();
  run.ERR_set_mark();
  try {
    return act();
  } finally {
    run.ERR_pop_to_mark();
  }
}

/** Afterwards, it has none at all. */
export function clearErrors<T>(act: () => T): T {
  const { run } = openssl();
  try {
    return act();
  } finally {
    run.ERR_clear_error();
  }
}

/** Does something for which only its own errors count. */
export function alone<T>(act: () => T): T {
  openssl().run.ERR_clear_error();
  return clearErrors(act);
}

// --- What programs forget ----------------------------------------------------------------------------------------------

/** Frees what belongs to an object once the browser has found that nobody has the object any more. */
export class Owner {
  readonly #registry: FinalizationRegistry<number>;

  constructor(free: Name) {
    this.#registry = new FinalizationRegistry((address) => void library.run[free](address));
  }

  own(object: object, address: number): void {
    this.#registry.register(object, address, object);
  }

  /** Somebody frees it earlier. */
  disown(object: object): void {
    this.#registry.unregister(object);
  }
}
