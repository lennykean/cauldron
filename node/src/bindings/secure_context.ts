// `SecureContext`: the settings of connections with TLS, and who is trusted. crypto_context.cc in Node.
//
// Trusted are the certificates in Node's own source, those in the file that `NODE_EXTRA_CA_CERTS` names, and those of
// the system if the program was started with `--use-system-ca` or `--use-openssl-ca`. All of this is as in Node, and
// nothing of ours comes on top.

import { environment } from '../environment.ts';
import { codedError } from '../failures.ts';
import * as files from '../files.ts';
import {
  asLatin1, asUtf8, clearErrors, constantText, cryptoError, errorLine, errorPlace, openssl, Owner, reasonOf, takeBytes, takeError, takeParts,
  withBytes, withText,
} from '../openssl.ts';
import { bytesOf, encode } from '../text.ts';
import { variable } from '../variables.ts';
import { asBuffer } from './buffer.ts';
import { NativeX509Certificate } from './certificates.ts';

const failed = (text: string): Error => codedError(Error, 'ERR_CRYPTO_OPERATION_FAILED', text);

/** A text or bytes, as `LoadBIO` takes them. */
const dataOf = (value: unknown): Uint8Array | undefined =>
  (typeof value === 'string' ? encode(value) : ArrayBuffer.isView(value) ? bytesOf(value) : undefined);

// --- Who is trusted ---------------------------------------------------------------------------------------------------

/** The name of a file with more certificates. Like Node, this looks once: what the program sets later changes nothing. */
let extraFile: string | undefined;
export const rememberExtraCertificates = (): void => void (extraFile = variable('NODE_EXTRA_CA_CERTS'));

/** All certificates in a text, each as PEM. Those in front of a broken one count, and the error is there as well. */
function split(data: Uint8Array): { certs: string[]; error: number } {
  return clearErrors(() => {
    const { run } = openssl();
    const list = withBytes(data, (at, size) => run.certs_split(at, size));
    const error = run.ERR_peek_last_error() >>> 0;
    return { certs: takeParts(list)!.map((part) => asLatin1(part!)), error };
  });
}

/** An error of the system in OpenSSL's words: `ERR_SYSTEM_FLAG` and the number. */
const systemFailure = (number: number): number => (0x8000_0000 | -number) >>> 0;

function readCertificates(path: string): { certs: string[]; error: number } {
  const data = files.readFile(path);
  return typeof data === 'number' ? { certs: [], error: systemFailure(data) } : split(data);
}

const tell = (text: string): void => void files.write(2, encode(`${text}\n`), -1);

function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

const bundled = once(() => {
  const { run } = openssl();
  return Array.from({ length: run.root_count() }, (_, index) => constantText(run.root_text(index))!);
});

const extra = once(() => {
  if (!extraFile) return [];
  const { certs, error } = readCertificates(extraFile);
  if (error) tell(`Warning: Ignoring extra certs from \`${extraFile}\`, load failed: ${errorLine(error)}`);
  return certs;
});

/** Where OpenSSL looks on such a system, if nobody has said otherwise. */
const system = once(() => {
  const file = variable('SSL_CERT_FILE') ?? '/etc/ssl/cert.pem';
  const folder = variable('SSL_CERT_DIR') ?? '/etc/ssl/certs';
  const certs = file ? readCertificates(file).certs : [];
  const entries = folder ? files.readdir(folder) : [];
  if (typeof entries === 'number') {
    tell(`Cannot open directory ${folder} to load OpenSSL certificates.`);
    return certs;
  }
  for (const { text } of entries) {
    const path = `${folder}/${text}`;
    if (files.kindOf(path) === 0) certs.push(...readCertificates(path).certs);
  }
  return certs;
});

const isOn = (option: string): boolean => environment.options[option] === true;

/** What the program has chosen instead of all this: `tls.setDefaultCACertificates`. */
let chosen: string[] | undefined;
let rootStore = 0;

function addAll(store: number, certs: string[]): void {
  if (certs.length) withBytes(encode(certs.join('\n')), (at, size) => openssl().run.store_add(store, at, size));
}

/** A new store with everything that is trusted by default. */
function newRootStore(): number {
  const { run } = openssl();
  const store = run.X509_STORE_new();
  if (chosen) {
    addAll(store, chosen);
    return store;
  }
  if (isOn('--use-openssl-ca')) {
    addAll(store, system());
  } else {
    if (!run.store_add_roots(store)) throw new Error('A certificate in the source of Node cannot be read');
    if (isOn('--use-system-ca')) addAll(store, system());
  }
  addAll(store, extra());
  return store;
}

/** The same store for all connections that want no other one. */
const getRootStore = (): number => (rootStore ||= newRootStore());

function resetRootCertStore(list: unknown[]): void {
  const certs: string[] = [];
  for (const item of list) {
    const data = dataOf(item);
    if (!data) throw cryptoError(0, 'Failed to load certificate data');
    const { certs: found, error } = split(data);
    if (error) throw cryptoError(error, 'Failed to parse certificate');
    certs.push(...found);
  }
  if (list.length && !certs.length) throw failed('No valid certificates found in the provided array');
  chosen = [...new Set(certs)];
  if (rootStore) openssl().run.X509_STORE_free(rootStore);
  rootStore = 0;
}

/**
 * Whether everybody is trusted whom Node trusts. If a program trusts fewer, the browser cannot check a certificate for
 * it, because that one does not know about this.
 */
export function trustsUsual(state: ContextState): boolean {
  const { ownCas } = state;
  if (!ownCas && !chosen) return !isOn('--use-openssl-ca');
  // The lines are not of the same length everywhere.
  const plain = (cert: string): string => cert.replace(/\s/g, '');
  const own = new Set((ownCas ? ownCas.flatMap((data) => split(data).certs) : chosen!).map(plain));
  return bundled().every((cert) => own.has(plain(cert)));
}

// --- `SecureContext` ----------------------------------------------------------------------------------------------------

const TLS1 = 0x0301;
const TLS1_2 = 0x0303;
const TLS1_3 = 0x0304;
const NO_CIPHER_MATCH = 185;
const UNSUPPORTED = 0x8_010c;
const PARTIAL_CHAIN = 0x8_0000;

/** The versions that an old name of a protocol stands for, and the side. */
function readMethod(name: string, min: number, max: number): [side: number, min: number, max: number] {
  const [, version, side] = /^(SSLv2|SSLv3|SSLv23|TLSv1|TLSv1_1|TLSv1_2|TLS)(?:_(server|client))?_method$/.exec(name) ?? [];
  const refuse = (text: string) => codedError(TypeError, 'ERR_TLS_INVALID_PROTOCOL_METHOD', text);
  if (!version) throw refuse(`Unknown method: ${name}`);
  if (version === 'SSLv2' || version === 'SSLv3') throw refuse(`${version} methods disabled`);
  const number = side === 'server' ? 1 : side === 'client' ? 2 : 0;
  if (version === 'SSLv23') return [number, min, TLS1_2];
  if (version === 'TLS') return [number, 0, TLS1_3];
  const only = version === 'TLSv1' ? TLS1 : version === 'TLSv1_1' ? TLS1 + 1 : TLS1_2;
  return [number, only, only];
}

const owner = new Owner('context_free');

/** For connections, see tls_wrap.ts. The object itself shows none of this to the program. */
export interface ContextState {
  address: number;
  hasOwnCa: boolean;
  hasOwnCrl: boolean;
  sessionIdContext: Uint8Array;
  /** The certificates that this one trusts, if they are not the usual ones. */
  ownCas: Uint8Array[] | undefined;
}
export let stateOf: (context: SecureContext) => ContextState;
export let isContext: (value: unknown) => value is SecureContext;

export class SecureContext {
  static readonly kTicketKeyReturnIndex = 0;
  static readonly kTicketKeyHMACIndex = 1;
  static readonly kTicketKeyAESIndex = 2;
  static readonly kTicketKeyNameIndex = 3;
  static readonly kTicketKeyIVIndex = 4;

  readonly #state: ContextState = { address: 0, hasOwnCa: false, hasOwnCrl: false, sessionIdContext: new Uint8Array(0), ownCas: [] };
  #hasOwnStore = false;

  static {
    stateOf = (context) => context.#state;
    isContext = (value): value is SecureContext => typeof value === 'object' && value !== null && #state in value;
  }

  /** The settings in the memory of OpenSSL. */
  get #context(): number {
    if (!this.#state.address) throw new Error('The secure context is closed');
    return this.#state.address;
  }

  get _external(): object {
    return this;
  }

  init(method: unknown, min: number, max: number): void {
    const { run } = openssl();
    let side = 0;
    max ||= TLS1_3;
    if (typeof method === 'string') [side, min, max] = readMethod(method, min, max);
    this.close();
    this.#state.address = run.context_new(side, min, max);
    if (!this.#state.address) throw cryptoError(takeError(), 'SSL_CTX_new');
    owner.own(this, this.#state.address);
  }

  close(): void {
    if (!this.#state.address) return;
    owner.disown(this);
    openssl().run.context_free(this.#state.address);
    this.#state.address = 0;
  }

  // --- What we show -----------------------------------------------------------------------------------------------

  setCert(cert: unknown): void {
    const data = dataOf(cert);
    if (data && !withBytes(data, (at, size) => openssl().run.context_set_cert(this.#context, at, size))) {
      throw cryptoError(takeError(), 'SSL_CTX_use_certificate_chain');
    }
  }

  setKey(key: unknown, password?: unknown): void {
    const data = dataOf(key);
    if (!data) return;
    const set = (word: number, wordSize: number) =>
      withBytes(data, (at, size) => openssl().run.context_set_key(this.#context, at, size, word, wordSize));
    const step = typeof password === 'string' ? withBytes(encode(password), set) : set(0, 0);
    if (step) throw cryptoError(takeError(), step === 1 ? 'PEM_read_bio_PrivateKey' : 'SSL_CTX_use_PrivateKey');
  }

  loadPKCS12(bundle: unknown, password?: unknown): void {
    const data = dataOf(bundle);
    if (!data) throw failed('Unable to load PFX certificate');
    this.#makeOwnStore();
    const set = (word: number) => withBytes(data, (at, size) => openssl().run.context_set_pfx(this.#context, at, size, word));
    clearErrors(() => {
      const word = password === undefined ? undefined : bytesOf(password as ArrayBufferView);
      const step = word ? withBytes(new Uint8Array([...word, 0]), set) : set(0);
      if (step === 2) throw failed('Unable to load private key from PFX data');
      if (step === 3) throw failed('Unable to load certificate from PFX data');
      if (!step) return;
      const error = takeError();
      if (openssl().run.error_reason(error) === UNSUPPORTED) {
        throw codedError(Error, 'ERR_CRYPTO_UNSUPPORTED_OPERATION', 'Unsupported PKCS12 PFX data');
      }
      throw new Error(reasonOf(error) ?? 'Unknown error');
    });
  }

  getCertificate(): unknown { return this.#certificate(0); }
  getIssuer(): unknown { return this.#certificate(1); }
  #certificate(isIssuer: number): unknown {
    const cert = openssl().run.context_cert(this.#context, isIssuer);
    return cert ? asBuffer(takeBytes(openssl().run.cert_der(cert))!) : null;
  }

  // --- Whom we trust ------------------------------------------------------------------------------------------------

  /** Before something is added: the store for all others stays as it is. */
  #makeOwnStore(): void {
    if (this.#hasOwnStore) return;
    const { run } = openssl();
    if (rootStore && run.context_store(this.#context) === rootStore) {
      const store = newRootStore();
      run.context_set_store(this.#context, store);
      run.X509_STORE_free(store);
    }
    this.#hasOwnStore = true;
  }

  addRootCerts(): void {
    clearErrors(() => openssl().run.context_set_store(this.#context, getRootStore()));
    this.#hasOwnStore = false;
    this.#state.ownCas = undefined;
  }

  addCACert(certs: unknown): void {
    const data = dataOf(certs);
    if (!data) return;
    this.#makeOwnStore();
    withBytes(data, (at, size) => openssl().run.context_add_ca(this.#context, at, size));
    this.#state.hasOwnCa = true;
    this.#state.ownCas?.push(data.slice());
  }

  useOwnCA(): void {
    this.#state.hasOwnCa = true;
  }

  addCRL(list: unknown): void {
    const data = dataOf(list);
    if (!data) return;
    this.#makeOwnStore();
    clearErrors(() => {
      if (!withBytes(data, (at, size) => openssl().run.context_add_crl(this.#context, at, size))) throw failed('Failed to parse CRL');
    });
    this.#state.hasOwnCrl = true;
  }

  setAllowPartialTrustChain(): void {
    this.#makeOwnStore();
    openssl().run.X509_STORE_set_flags(openssl().run.context_store(this.#context), PARTIAL_CHAIN);
  }

  // --- How we talk ------------------------------------------------------------------------------------------------------

  setCiphers(list: string): void {
    clearErrors(() => {
      if (withText(list, (at) => openssl().run.context_set_ciphers(this.#context, at))) return;
      const error = takeError();
      // Nothing but TLS 1.3 is wanted.
      if (!list && openssl().run.error_reason(error) === NO_CIPHER_MATCH) return;
      throw cryptoError(error, 'Failed to set ciphers');
    });
  }

  setCipherSuites(list: string): void {
    clearErrors(() => {
      if (!withText(list, (at) => openssl().run.context_set_suites(this.#context, at))) throw cryptoError(takeError(), 'Failed to set ciphers');
    });
  }

  setSigalgs(list: string): void {
    clearErrors(() => {
      if (!withText(list, (at) => openssl().run.context_set_signatures(this.#context, at))) throw cryptoError(takeError());
    });
  }

  setECDHCurve(list: string): void {
    if (list === 'auto' || withText(list, (at) => openssl().run.context_set_groups(this.#context, at))) return;
    throw failed('Failed to set ECDH curve');
  }

  setDHParam(value: unknown): string | undefined {
    const { run } = openssl();
    const data = value === true ? undefined : dataOf(value);
    if (value !== true && !data) return undefined;
    const bits = clearErrors(() => (data
      ? withBytes(data, (at, size) => run.context_set_dh(this.#context, at, size)) : run.context_set_dh(this.#context, 0, 0)));
    if (bits < 0) throw failed('Error setting temp DH parameter');
    if (bits && bits < 1024) throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', 'DH parameter is less than 1024 bits');
    return bits && bits < 2048 ? 'DH parameter is less than 2048 bits' : undefined;
  }

  setMinProto(version: number): void { openssl().run.context_set_version(this.#context, 0, version); }
  setMaxProto(version: number): void { openssl().run.context_set_version(this.#context, 1, version); }
  getMinProto(): number { return openssl().run.context_version(this.#context, 0); }
  getMaxProto(): number { return openssl().run.context_version(this.#context, 1); }
  setOptions(options: number): void { openssl().run.context_set_options(this.#context, Math.trunc(options)); }

  setSessionIdContext(text: string): void {
    const id = encode(text);
    if (withBytes(id, (at, size) => openssl().run.context_set_session_id(this.#context, at, size)) !== 1) {
      throw clearErrors(() => new TypeError(errorPlace()));
    }
    this.#state.sessionIdContext = id;
  }

  setSessionTimeout(seconds: number): void { openssl().run.context_set_timeout(this.#context, seconds); }

  getTicketKeys(): Uint8Array {
    const at = openssl().run.context_ticket(this.#context);
    return asBuffer(openssl().bytes.slice(at, at + 48));
  }

  setTicketKeys(keys: ArrayBufferView): boolean {
    openssl().bytes.set(bytesOf(keys), openssl().run.context_ticket(this.#context));
    return true;
  }

  setCertificateCompression(): never {
    throw codedError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'Certificate compression is not part of the Node of Cauldron');
  }

  /** Only Node's own tests use this one. */
  enableTicketKeyCallback(): never {
    throw new Error('enableTicketKeyCallback is not part of the Node of Cauldron');
  }
}

/** What the program has chosen, in the order of OpenSSL's sets. */
function listChosen(): string[] {
  const all = chosen!.map((text) => ({ text, key: new NativeX509Certificate(encode(text)).fingerprint() as string }));
  return all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ text }) => text);
}

export const contextBinding = {
  SecureContext,
  getBundledRootCertificates: () => bundled().slice(),
  getExtraCACertificates: () => extra().slice(),
  getSystemCACertificates: () => system().slice(),
  getUserRootCertificates: listChosen,
  resetRootCertStore,
  /** With Node, this begins early what takes long. Here it would only keep everything else waiting. */
  startLoadingCertificatesOffThread() {},
  getCertificateCompressionAlgorithms: () => [],
  // Node always adds those of TLS 1.3, also two that nobody uses unless a program asks for them.
  getSSLCiphers: () => [
    ...clearErrors(() => takeParts(openssl().run.tls_ciphers())!.map((part) => asUtf8(part!))),
    'tls_aes_256_gcm_sha384', 'tls_chacha20_poly1305_sha256', 'tls_aes_128_gcm_sha256', 'tls_aes_128_ccm_8_sha256', 'tls_aes_128_ccm_sha256',
  ],
};
