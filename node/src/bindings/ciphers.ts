// Ciphers: crypto_cipher.cc, and the jobs for WebCrypto of crypto_aes.cc, crypto_chacha20_poly1305.cc and crypto_rsa.cc.

import { description, environment } from '../environment.ts';
import { alone, call, constantText, cryptoError, jobError, NOTHING, openssl, Owner, takeBytes, takeError } from '../openssl.ts';
import { bytesOf } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { checkDigest, hasDigest, input } from './hashes.ts';
import { BytesJob, Job } from './jobs.ts';
import { keyOf, readPrivate, readPublic, secretOf, type KeyArguments, type KeyObjectHandle } from './keys.ts';

const constants = description.bindings.crypto;

// --- What OpenSSL knows ------------------------------------------------------------------------------------------------

/** `EVP_CIPH_..._MODE`, with the names that `getCipherInfo` gives them. */
const MODES: Record<number, string> = {
  0: 'stream', 1: 'ecb', 2: 'cbc', 3: 'cfb', 4: 'ofb', 5: 'ctr', 6: 'gcm', 7: 'ccm',
  0x1_0001: 'xts', 0x1_0002: 'wrap', 0x1_0003: 'ocb', 0x1_0004: 'siv', 0x1_0005: 'gcm-siv',
};
/** `NID_chacha20_poly1305`. OpenSSL calls it a stream, but it has a tag as the others with one. */
const CHACHA = 1018;
/** `EVP_CTRL_AEAD_...` */
const SET_IV_SIZE = 0x9;
const GET_TAG = 0x10;
const SET_TAG = 0x11;
/** `EVP_CIPHER_CTX_FLAG_WRAP_ALLOW` */
const ALLOW_WRAP = 1;
/** The usual size of a tag. */
const TAG_SIZE = 16;

interface Cipher {
  readonly address: number;
  readonly mode: string;
  readonly number: number;
  readonly keySize: number;
  readonly ivSize: number;
  readonly blockSize: number;
  readonly isChaCha: boolean;
  readonly isCts: boolean;
  /** It says on its own whether somebody has changed the data. */
  readonly hasTag: boolean;
}

/** Those that somebody has used. OpenSSL makes some of them only when it is asked, and nobody would free them. */
const known = new Map<string | number, Cipher>();

function findCipher(name: string | number): Cipher | undefined {
  const found = known.get(name);
  if (found) return found;
  const address = typeof name === 'string' ? call('cipher_find', name, 0) : call('cipher_find', 0, name);
  if (!address) return undefined;
  const { run } = openssl();
  const mode = MODES[run.EVP_CIPHER_get_mode(address)] ?? '';
  const number = run.EVP_CIPHER_get_nid(address);
  const isChaCha = number === CHACHA;
  const cipher = {
    address, mode, number, isChaCha,
    keySize: run.EVP_CIPHER_get_key_length(address),
    ivSize: run.EVP_CIPHER_get_iv_length(address),
    blockSize: run.EVP_CIPHER_get_block_size(address),
    isCts: run.cipher_is_cts(address) !== 0,
    hasTag: isChaCha || ['gcm', 'ccm', 'ocb', 'siv', 'gcm-siv'].includes(mode),
  };
  known.set(name, cipher);
  return cipher;
}

const isGcmTag = (size: number): boolean => size === 4 || size === 8 || (size >= 12 && size <= 16);

function getCipherInfo(info: Record<string, unknown>, name: string | number, keySize?: number, ivSize?: number): object | undefined {
  return alone(() => {
    const cipher = findCipher(name);
    if (!cipher || !takes(cipher, keySize, ivSize)) return undefined;
    if (cipher.mode) info.mode = cipher.mode;
    info.name = constantText(call('cipher_name', cipher.address))!.toLowerCase();
    if (cipher.number) info.nid = cipher.number;
    if (cipher.mode !== 'stream') info.blockSize = cipher.blockSize;
    if (ivSize ?? cipher.ivSize) info.ivLength = ivSize ?? cipher.ivSize;
    info.keyLength = keySize ?? cipher.keySize;
    return info;
  });
}

/** Whether a cipher can work with a key and a start of these sizes. */
function takes(cipher: Cipher, keySize: number | undefined, ivSize: number | undefined): boolean {
  if (keySize === undefined && ivSize === undefined) return true;
  const context = new Context(cipher, true);
  try {
    if (keySize !== undefined && !context.setKeySize(keySize)) return false;
    if (ivSize === undefined) return true;
    switch (cipher.mode) {
      case 'ccm': return ivSize >= 7 && ivSize <= 13;
      case 'gcm': return true;
      case 'ocb': return context.control(SET_IV_SIZE, ivSize);
      default: return ivSize === cipher.ivSize;
    }
  } finally {
    context.free();
  }
}

// --- One use of a cipher ----------------------------------------------------------------------------------------------

const owner = new Owner('EVP_CIPHER_CTX_free');

/** `EVP_CIPHER_CTX` */
class Context {
  readonly #address: number;
  readonly cipher: Cipher;
  readonly #isEncrypting: boolean;

  constructor(cipher: Cipher, isEncrypting: boolean) {
    this.cipher = cipher;
    this.#isEncrypting = isEncrypting;
    this.#address = call('EVP_CIPHER_CTX_new');
    owner.own(this, this.#address);
    if (cipher.mode === 'wrap') call('EVP_CIPHER_CTX_set_flags', this.#address, ALLOW_WRAP);
    if (call('EVP_CipherInit_ex', this.#address, cipher.address, 0, 0, 0, Number(isEncrypting)) !== 1) throw this.#failure();
  }

  #failure(): Error {
    return cryptoError(openssl().run.ERR_peek_error() >>> 0, 'Failed to initialize cipher');
  }

  free(): void {
    owner.disown(this);
    call('EVP_CIPHER_CTX_free', this.#address);
  }

  setKeySize(size: number): boolean {
    return call('EVP_CIPHER_CTX_set_key_length', this.#address, size) > 0;
  }
  setPadding(isOn: boolean): boolean {
    return call('EVP_CIPHER_CTX_set_padding', this.#address, Number(isOn)) !== 0;
  }
  setOption(name: string, value: string): boolean {
    return call('cipher_set', this.#address, name, value) !== 0;
  }

  /** Gives it the key and where to start. It takes only the addresses, so both need their right size. */
  start(key: Uint8Array, iv: Uint8Array | undefined): void {
    const { run } = openssl();
    // A key of no bytes is one, too. It must not look as if there was none.
    const isOk = withBlocks([key, iv], ([keyAt, ivAt]) => run.EVP_CipherInit_ex(this.#address, 0, 0, keyAt!, ivAt!, Number(this.#isEncrypting)) === 1);
    if (!isOk) throw this.#failure();
  }

  control(what: number, size: number, bytes?: Uint8Array): boolean {
    return withBlocks([bytes], ([at]) => openssl().run.EVP_CIPHER_CTX_ctrl(this.#address, what, size, at!) > 0);
  }

  /** The tag of what it has encrypted. */
  tag(size: number): Uint8Array | undefined {
    const { run, allocate } = library();
    const at = allocate(size);
    try {
      return run.EVP_CIPHER_CTX_ctrl(this.#address, GET_TAG, size, at) > 0 ? openssl().bytes.slice(at, at + size) : undefined;
    } finally {
      run.free(at);
    }
  }

  /** Data that is not for the result, or only the size of the data that will come. */
  tell(data: Uint8Array | number): boolean {
    const [bytes, size] = typeof data === 'number' ? [undefined, data] : [data, data.length];
    return withBlocks([bytes, new Uint8Array(4)], ([at, sizeAt]) => openssl().run.EVP_CipherUpdate(this.#address, 0, sizeAt!, at!, size) === 1);
  }

  update(data: Uint8Array): Answer {
    // When it wraps a key, the result can be longer than one more block.
    const most = data.length + Math.max(this.cipher.blockSize, 16);
    return withBlocks([data], ([at]) => this.#answer(most, (to, sizeAt) => openssl().run.EVP_CipherUpdate(this.#address, to, sizeAt, at!, data.length)));
  }

  final(): Answer {
    return this.#answer(Math.max(this.cipher.blockSize, 32), (to, sizeAt) => openssl().run.EVP_CipherFinal_ex(this.#address, to, sizeAt));
  }

  #answer(most: number, act: (to: number, sizeAt: number) => number): Answer {
    const { run, allocate } = library();
    const at = allocate(4 + most);
    try {
      openssl().words[at >>> 2] = 0;
      const isOk = act(at + 4, at) === 1;
      const size = openssl().words[at >>> 2]! | 0;
      return { isOk, bytes: size > 0 ? openssl().bytes.slice(at + 4, at + 4 + Math.min(size, most)) : new Uint8Array(0) };
    } finally {
      // It may have been a secret.
      openssl().bytes.fill(0, at, at + 4 + most);
      run.free(at);
    }
  }
}

interface Answer {
  readonly isOk: boolean;
  readonly bytes: Uint8Array;
}

function library() {
  const { run } = openssl();
  return { run, allocate: (size: number) => openssl().allocate(size) };
}

/** Bytes that are only there during a call, by their addresses. */
function withBlocks<T>(blocks: (Uint8Array | undefined)[], act: (addresses: number[]) => T): T {
  const { run } = openssl();
  const addresses = blocks.map((bytes) => {
    if (!bytes) return 0;
    const at = openssl().allocate(bytes.length + 1);
    openssl().bytes.set(bytes, at);
    return at;
  });
  try {
    return act(addresses);
  } finally {
    addresses.forEach((at, index) => {
      if (!at) return;
      openssl().bytes.fill(0, at, at + blocks[index]!.length);
      run.free(at);
    });
  }
}

// --- `Cipheriv` and `Decipheriv` ---------------------------------------------------------------------------------------

/** How much data CCM takes, by the size of the start: the shorter the counter, the less. */
const CCM_MOST: Record<number, number> = { 12: 16_777_215, 13: 65_535 };
const MOST = 0x7fff_ffff;
/** OpenSSL takes no more parts of additional data with SIV. */
const SIV_PARTS = 126;

let hasWarned = false;

class CipherBase {
  readonly #isEncrypting: boolean;
  readonly #cipher: Cipher;
  /** It is gone after the end. */
  #context: Context | undefined;
  #most = MOST;
  #tagSize: number | undefined;
  #tag: Uint8Array | undefined;
  #hasTag = false;
  /** Some modes need all the data at once. */
  #hasAll = false;
  /** The data was not what it should be, which only the end says. */
  #isWrong = false;
  #parts = 0;

  constructor(isEncrypting: boolean, name: string, secret: unknown, start: ArrayBufferView | null, tagSize?: number, ctsMode?: string, xtsStandard?: string) {
    this.#isEncrypting = isEncrypting;
    this.#cipher = alone(() => {
      const cipher = findCipher(name);
      if (!cipher) throw cryptoFailure('CRYPTO_UNKNOWN_CIPHER');
      const iv = start === null ? NOTHING : bytesOf(start);
      checkStart(cipher, iv.length);
      const context = new Context(cipher, isEncrypting);
      try {
        for (const [option, api, value] of [['ctsMode', 'cts_mode', ctsMode], ['xtsStandard', 'xts_standard', xtsStandard]] as const) {
          if (typeof value === 'string' && !context.setOption(api, value)) throw cryptoFailure('CRYPTO_UNSUPPORTED_OPERATION', `${name} does not support the ${option} option`);
        }
        if (cipher.hasTag) this.#prepareTag(context, name, iv.length, tagSize !== undefined && tagSize >= 0 ? tagSize : undefined);
        const key = secretOf(secret);
        if (!context.setKeySize(key.length)) throw cryptoFailure('CRYPTO_INVALID_KEYLEN');
        context.start(key, iv.length ? iv : undefined);
      } catch (error) {
        context.free();
        throw error;
      }
      this.#context = context;
      return cipher;
    });
  }

  get #isSiv(): boolean {
    return this.#cipher.mode === 'siv' || this.#cipher.mode === 'gcm-siv';
  }

  #prepareTag(context: Context, name: string, ivSize: number, size: number | undefined): void {
    const { cipher } = context;
    const isSiv = cipher.mode === 'siv' || cipher.mode === 'gcm-siv';
    if (!isSiv && !context.control(SET_IV_SIZE, ivSize)) throw cryptoFailure('CRYPTO_INVALID_IV');
    if (cipher.mode === 'ccm') this.#most = CCM_MOST[ivSize] ?? MOST;
    if (size === undefined) {
      if (cipher.mode === 'gcm') return;
      if (!isSiv && !cipher.isChaCha) throw cryptoFailure('CRYPTO_INVALID_AUTH_TAG', `authTagLength required for ${name}`);
      this.#tagSize = TAG_SIZE;
      return;
    }
    const isRight = isSiv ? size === TAG_SIZE : cipher.mode === 'gcm' ? isGcmTag(size) : context.control(SET_TAG, size);
    if (!isRight) throw cryptoFailure('CRYPTO_INVALID_AUTH_TAG', `Invalid authentication tag length: ${size}`);
    this.#tagSize = size;
  }

  getAuthTag(): Uint8Array | undefined {
    return this.#isEncrypting && this.#tag ? asBuffer(this.#tag.slice()) : undefined;
  }

  setAuthTag(given: ArrayBufferView): boolean {
    const context = this.#context;
    if (!context || !this.#cipher.hasTag || this.#isEncrypting || this.#hasTag || (this.#isSiv && this.#hasAll)) return false;
    const tag = bytesOf(given);
    const isGcm = this.#cipher.mode === 'gcm';
    const isRight = (isGcm && this.#tagSize === undefined) || this.#tagSize === tag.length;
    if (!isRight || (isGcm && !isGcmTag(tag.length))) throw cryptoFailure('CRYPTO_INVALID_AUTH_TAG', `Invalid authentication tag length: ${tag.length}`);
    if (isGcm && this.#tagSize === undefined && tag.length !== TAG_SIZE) warnAboutTag();
    this.#tagSize = tag.length;
    return alone(() => {
      if (!context.control(SET_TAG, tag.length, tag)) return false;
      this.#hasTag = true;
      return true;
    });
  }

  setAAD(data: ArrayBufferView, size: number): boolean {
    const context = this.#context;
    if (!context || !this.#cipher.hasTag || (this.#isSiv && this.#hasAll)) return false;
    const isSiv = this.#cipher.mode === 'siv';
    if (isSiv && this.#parts >= SIV_PARTS) return false;
    return alone(() => {
      if (this.#cipher.mode === 'ccm') {
        if (size < 0) throw cryptoFailure('MISSING_ARGS', 'options.plaintextLength required for CCM mode with AAD');
        this.#checkSize(size);
        if (!context.tell(size)) return false;
      }
      const isOk = context.tell(bytesOf(data));
      if (isOk && isSiv) this.#parts++;
      return isOk;
    });
  }

  #checkSize(size: number): void {
    if (size > this.#most) throw cryptoFailure('CRYPTO_INVALID_MESSAGELEN');
  }

  update(data: unknown, encoding?: unknown): Uint8Array {
    return alone(() => {
      const failure = () => cryptoError(openssl().run.ERR_peek_error() >>> 0, 'Trying to add data in unsupported state');
      const context = this.#context;
      const bytes = input(data, encoding);
      if (!context) throw failure();
      const { mode, isCts } = this.#cipher;
      const isCcm = mode === 'ccm';
      if (isCcm) this.#checkSize(bytes.length);
      const isLateCheck = !this.#isEncrypting && (isCcm || this.#isSiv);
      const isOnce = isCts || mode === 'xts' || mode === 'wrap';
      if ((isLateCheck || isOnce || this.#isSiv) && this.#hasAll) throw failure();
      const { isOk, bytes: result } = context.update(bytes);
      if (isLateCheck || this.#isSiv || (isOnce && isOk)) this.#hasAll = true;
      if (isOk) return asBuffer(result);
      if (!isLateCheck) throw failure();
      this.#isWrong = true;
      return asBuffer(new Uint8Array(0));
    });
  }

  setAutoPadding(isOn = true): boolean {
    return this.#context !== undefined && this.#context.setPadding(isOn);
  }

  final(): Uint8Array {
    const context = this.#context;
    if (!context) throw cryptoFailure('CRYPTO_INVALID_STATE');
    this.#context = undefined;
    return alone(() => {
      try {
        const bytes = this.#end(context);
        if (bytes) return asBuffer(bytes);
        throw cryptoError(openssl().run.ERR_peek_error() >>> 0, this.#cipher.hasTag ? 'Unsupported state or unable to authenticate data' : 'Unsupported state');
      } finally {
        context.free();
      }
    });
  }

  #end(context: Context): Uint8Array | undefined {
    const { mode, isCts, hasTag } = this.#cipher;
    if ((this.#isSiv || isCts || mode === 'xts' || mode === 'wrap') && !this.#hasAll) return undefined;
    if (!this.#isEncrypting && mode === 'ccm') return this.#hasTag && this.#hasAll && !this.#isWrong ? NOTHING.slice() : undefined;
    const { isOk, bytes } = context.final();
    if (!isOk) return undefined;
    if (!this.#isEncrypting || !hasTag) return bytes;
    this.#tag = context.tag(this.#tagSize ?? TAG_SIZE);
    return this.#tag && bytes;
  }
}

function checkStart(cipher: Cipher, size: number): void {
  const isRight = cipher.mode === 'siv' ? size === 0
    : cipher.isChaCha ? size > 0 && size <= 12
      : cipher.hasTag && cipher.mode !== 'gcm-siv' ? size > 0
        : size === cipher.ivSize;
  if (!isRight) throw cryptoFailure('CRYPTO_INVALID_IV');
}

function warnAboutTag(): void {
  if (hasWarned) return;
  hasWarned = true;
  environment.process.emitWarning('Using AES-GCM authentication tags of less than 128 bits without specifying the authTagLength option '
    + 'when initializing decryption is deprecated.', 'DeprecationWarning', 'DEP0182');
}

// --- With a public or a private key --------------------------------------------------------------------------------

/** The ways of `rsa_use` in crypto.c. */
const RSA_WAYS = { encrypt: 0, decrypt: 1, sign: 2, recover: 3 } as const;

/** One of the four functions of `crypto` that encrypt or decrypt with RSA. */
const rsaFunction = (way: keyof typeof RSA_WAYS, isPrivate: boolean) => (...given: unknown[]): Uint8Array => alone(() => {
  const key = keyOfInput(given as unknown as KeyArguments, isPrivate);
  const [data, padding, digest, label, mask] = given.slice(5) as [ArrayBufferView, number, string?, ArrayBufferView?, string?];
  for (const name of [digest, mask]) if (name !== undefined && !hasDigest(name)) throw cryptoFailure('OSSL_EVP_INVALID_DIGEST');
  const bytes = takeBytes(call('rsa_use', key, RSA_WAYS[way], bytesOf(data), padding, digest, mask, label ? bytesOf(label) : NOTHING));
  if (!bytes) throw cryptoError(takeError());
  return asBuffer(bytes);
});

const keyOfInput = (given: KeyArguments, isPrivate: boolean): number => {
  const { key } = (isPrivate ? readPrivate : readPublic)(given);
  if (!key) throw cryptoFailure('CRYPTO_INVALID_KEYTYPE');
  return key.address;
};

// --- For WebCrypto ------------------------------------------------------------------------------------------------------

/** All the data at once. The tag is at the end of what is encrypted. */
abstract class CipherJob extends Job {
  protected readonly isEncrypting: boolean;
  protected readonly key: KeyObjectHandle;
  protected readonly data: Uint8Array;

  constructor(mode: number, way: number, key: KeyObjectHandle, data: ArrayBufferView) {
    super('CIPHERREQUEST', mode);
    this.isEncrypting = way === constants.kWebCryptoCipherEncrypt;
    this.key = key;
    this.data = bytesOf(data).slice();
  }

  protected work(): unknown {
    return alone(() => {
      const bytes = this.compute();
      if (!bytes) throw jobError('Cipher job failed');
      return bytes.slice().buffer;
    });
  }

  protected abstract compute(): Uint8Array | undefined;

  /** `iv` has the size that the cipher expects, or one that it takes. */
  protected use(cipher: Cipher, iv: Uint8Array, data: Uint8Array, tagSize = 0, extra: Uint8Array = NOTHING): Uint8Array | undefined {
    const secret = secretOf(this.key);
    const context = new Context(cipher, this.isEncrypting);
    try {
      if (cipher.hasTag && !cipher.isChaCha && !context.control(SET_IV_SIZE, iv.length)) return undefined;
      if (!context.setKeySize(secret.length)) return undefined;
      context.start(secret, iv);
      if (cipher.mode === 'ocb' && !context.control(SET_TAG, tagSize)) return undefined;
      let tag: Uint8Array | undefined;
      if (tagSize && !this.isEncrypting) {
        if (data.length < tagSize) return undefined;
        tag = data.subarray(data.length - tagSize);
        data = data.subarray(0, data.length - tagSize);
        if (!context.control(SET_TAG, tagSize, tag)) return undefined;
      }
      if (extra.length && !context.tell(extra)) return undefined;
      const parts: Uint8Array[] = [];
      for (const answer of data.length ? [() => context.update(data), () => context.final()] : [() => context.final()]) {
        const { isOk, bytes } = answer();
        if (!isOk) return undefined;
        parts.push(bytes);
      }
      if (tagSize && this.isEncrypting) {
        tag = context.tag(tagSize);
        if (!tag) return undefined;
        parts.push(tag);
      }
      return joined(parts);
    } finally {
      context.free();
    }
  }
}

function joined(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** The names in OpenSSL for the variants of AES, such as `kKeyVariantAES_CTR_128`. */
const AES_NAMES = new Map(Object.entries(constants).flatMap(([name, value]): [number, string][] => {
  const [, mode, bits] = /^kKeyVariantAES_([A-Z]+)_(\d+)$/.exec(name) ?? [];
  if (mode === undefined) return [];
  return [[value as number, mode === 'KW' ? `id-aes${bits}-wrap` : `aes-${bits}-${mode.toLowerCase()}`]];
}));

/** The start of RFC 3394. */
const WRAP_START = new Uint8Array(8).fill(0xa6);
const AES_BLOCK = 16;

class AESCipherJob extends CipherJob {
  readonly #cipher: Cipher;
  readonly #iv: Uint8Array;
  readonly #size: number = 0;
  readonly #extra: Uint8Array;

  constructor(mode: number, way: number, key: KeyObjectHandle, data: ArrayBufferView, variant: number, start?: ArrayBufferView, size?: number, extra?: ArrayBufferView) {
    super(mode, way, key, data);
    const cipher = findCipher(AES_NAMES.get(variant)!);
    if (!cipher) throw cryptoFailure('CRYPTO_UNKNOWN_CIPHER');
    this.#cipher = cipher;
    this.#iv = cipher.mode === 'wrap' ? WRAP_START : bytesOf(start!).slice();
    this.#extra = extra ? bytesOf(extra).slice() : NOTHING;
    const { length } = this.#iv;
    if (cipher.mode === 'ctr') {
      if (length !== AES_BLOCK || !size || size > 128) throw cryptoFailure('CRYPTO_INVALID_COUNTER');
      this.#size = size;
    } else if (cipher.hasTag) {
      if (size === undefined || size > 128) throw cryptoFailure('CRYPTO_INVALID_TAG_LENGTH');
      this.#size = size;
    }
    const isRight = cipher.mode === 'gcm' ? length > 0 : cipher.mode === 'ocb' ? length > 0 && length <= 15 : length >= cipher.ivSize;
    if (!isRight) throw cryptoFailure('CRYPTO_INVALID_IV');
  }

  protected compute(): Uint8Array | undefined {
    const { mode } = this.#cipher;
    if (mode === 'ctr') return this.#count();
    if (mode === 'wrap' && this.data.length < (this.isEncrypting ? 16 : 24)) return undefined;
    return this.use(this.#cipher, this.#iv, this.data, this.#size, this.#extra);
  }

  /** The program says how many bits of the block count. Only these begin again at zero, which OpenSSL cannot do. */
  #count(): Uint8Array | undefined {
    const mask = (1n << BigInt(this.#size)) - 1n;
    const start = this.#iv.reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
    const blocks = BigInt(Math.ceil(this.data.length / AES_BLOCK));
    if (blocks > mask + 1n) return undefined;
    const left = mask + 1n - (start & mask);
    if (left >= blocks) return this.use(this.#cipher, this.#iv, this.data);
    const at = Number(left) * AES_BLOCK;
    const again = new Uint8Array(AES_BLOCK);
    let rest = start & ~mask;
    for (let index = AES_BLOCK - 1; index >= 0; index--, rest >>= 8n) again[index] = Number(rest & 0xffn);
    const parts = [this.use(this.#cipher, this.#iv, this.data.subarray(0, at)), this.use(this.#cipher, again, this.data.subarray(at))];
    return parts[0] && parts[1] && joined(parts as Uint8Array[]);
  }
}

class ChaCha20Poly1305CipherJob extends CipherJob {
  readonly #iv: Uint8Array;
  readonly #extra: Uint8Array;

  constructor(mode: number, way: number, key: KeyObjectHandle, data: ArrayBufferView, start: ArrayBufferView, extra?: ArrayBufferView) {
    super(mode, way, key, data);
    this.#iv = bytesOf(start).slice();
    if (this.#iv.length !== 12) throw cryptoFailure('CRYPTO_INVALID_IV');
    this.#extra = extra ? bytesOf(extra).slice() : NOTHING;
  }

  protected compute(): Uint8Array | undefined {
    if (secretOf(this.key).length !== 32) throw new Error('Invalid key type');
    return this.use(findCipher('chacha20-poly1305')!, this.#iv, this.data, TAG_SIZE, this.#extra);
  }
}

class RSACipherJob extends BytesJob {
  readonly #act: () => Uint8Array<ArrayBuffer> | undefined;

  constructor(mode: number, way: number, key: KeyObjectHandle, data: ArrayBufferView, variant: number, digest: string, label?: ArrayBufferView) {
    super('CIPHERREQUEST', mode);
    if (variant !== constants.kKeyVariantRSA_OAEP) throw cryptoFailure('CRYPTO_INVALID_KEYTYPE');
    checkDigest(digest);
    const [bytes, note] = [bytesOf(data).slice(), label ? bytesOf(label).slice() : NOTHING];
    const kind = way === constants.kWebCryptoCipherEncrypt ? RSA_WAYS.encrypt : RSA_WAYS.decrypt;
    this.#act = () => takeBytes(call('rsa_use', keyOf(key).address, kind, bytes, description.constants.crypto.RSA_PKCS1_OAEP_PADDING, digest, digest, note));
  }

  protected override readonly failure = 'Cipher job failed';
  protected compute(): Uint8Array<ArrayBuffer> | undefined {
    return this.#act();
  }
}

export const cipherBinding = {
  CipherBase, getCipherInfo, AESCipherJob, ChaCha20Poly1305CipherJob, RSACipherJob,
  publicEncrypt: rsaFunction('encrypt', false),
  privateDecrypt: rsaFunction('decrypt', true),
  privateEncrypt: rsaFunction('sign', true),
  publicDecrypt: rsaFunction('recover', false),
};
