// `internalBinding('tls_wrap')`: a stream that is encrypted, on top of another one. crypto_tls.cc in Node.
//
// OpenSSL never touches the connection itself. What comes from the other side goes into its memory, and what it wants
// to send is taken from there. While it works, it calls the program at some places: OpenSSL is not done with its work
// then, so whatever would call it again for the same connection has to wait.

import { AsyncWrap, keepContext } from '../async.ts';
import { makeDigest } from '../digests.ts';
import { Detour, isPlaceholder, SCRY } from '../detour.ts';
import { environment, symbols } from '../environment.ts';
import { codedError } from '../failures.ts';
import { continueNext, doSoon, loopTime } from '../loop.ts';
import {
  asLatin1, clearErrors, type Connection, connectionError, constantText, cryptoError, errorPlace, forgetErrors, openssl, Owner, takeBytes,
  takeError, takeParts, withBytes, withConnection, withText,
} from '../openssl.ts';
import { knock } from '../sockets.ts';
import { type Done, EOF, divert, isClosing, shutDown, StreamBase, writeTo } from '../stream-base.ts';
import { bytesOf, decodeUtf8, encode } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { NativeX509Certificate, toObject } from './certificates.ts';
import { type ContextState, isContext, type SecureContext, stateOf, trustsUsual } from './secure_context.ts';

const EPROTO = -71;
const ECANCELED = -125;

/** `SSL_ERROR_...` */
const Failure = { Ssl: 1, Syscall: 5, ZeroReturn: 6 } as const;
/** How much OpenSSL gives away at a time: one record. */
const CLEAR_SIZE = 16_384;
/** How much goes to the stream below at a time. */
const MOST_OUT = 131_072;
const MOST_SESSION = 10 * 1024;

const owner = new Owner('SSL_free');

/**
 * What a program gets as the certificate of a site if the browser has checked the real one. Node's own look at the name
 * lets it pass, see patches.ts. One that a program brings along does not find what it looks for.
 */
const checkedByBrowser = Object.freeze({});

const buffer = (bio: number): Uint8Array | undefined => {
  const bytes = takeBytes(bio);
  return bytes && asBuffer(bytes);
};

/** The names of `X509_V_ERR_...` that Node knows. */
const VERDICTS: Record<number, string> = {
  2: 'UNABLE_TO_GET_ISSUER_CERT', 3: 'UNABLE_TO_GET_CRL', 4: 'UNABLE_TO_DECRYPT_CERT_SIGNATURE', 5: 'UNABLE_TO_DECRYPT_CRL_SIGNATURE',
  6: 'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY', 7: 'CERT_SIGNATURE_FAILURE', 8: 'CRL_SIGNATURE_FAILURE', 9: 'CERT_NOT_YET_VALID',
  10: 'CERT_HAS_EXPIRED', 11: 'CRL_NOT_YET_VALID', 12: 'CRL_HAS_EXPIRED', 13: 'ERROR_IN_CERT_NOT_BEFORE_FIELD',
  14: 'ERROR_IN_CERT_NOT_AFTER_FIELD', 15: 'ERROR_IN_CRL_LAST_UPDATE_FIELD', 16: 'ERROR_IN_CRL_NEXT_UPDATE_FIELD', 17: 'OUT_OF_MEM',
  18: 'DEPTH_ZERO_SELF_SIGNED_CERT', 19: 'SELF_SIGNED_CERT_IN_CHAIN', 20: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  21: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 22: 'CERT_CHAIN_TOO_LONG', 23: 'CERT_REVOKED', 25: 'PATH_LENGTH_EXCEEDED', 26: 'INVALID_PURPOSE',
  27: 'CERT_UNTRUSTED', 28: 'CERT_REJECTED', 62: 'HOSTNAME_MISMATCH', 79: 'INVALID_CA',
};
const [NO_ISSUER, SELF_SIGNED, UNVERIFIED] = [2, 18, 21];

/** `VerifyError`: what is wrong with the certificate of the other side. */
function verdictError(verdict: number): Error {
  let text = constantText(openssl().run.X509_verify_cert_error_string(verdict))!;
  if (verdict === UNVERIFIED || verdict === SELF_SIGNED || (verdict === NO_ISSUER && !environment.options['--use-system-ca'])) {
    text += '; if the root CA is installed locally, try running Node.js with --use-system-ca';
  }
  return Object.assign(new Error(text), { code: VERDICTS[verdict] ?? 'UNSPECIFIED' });
}

export class TLSWrap extends StreamBase implements Connection {
  readonly #below: StreamBase;
  readonly #isServer: boolean;
  /** The settings that belong to it. OpenSSL counts who uses them, but the certificates to trust are asked for here. */
  #context: SecureContext | undefined;
  #trust: ContextState | undefined;
  #store = 0;
  #ssl = 0;
  /** OpenSSL is at work for this connection, so many times inside of each other. */
  #depth = 0;
  #thrown: { error: unknown } | undefined;
  #mustFree = false;

  #cycles = 0;
  #isCycleComing = false;
  #isOver = false;
  #isEstablished = false;
  #isShutdown = false;
  /** Somebody else still writes to the stream below. */
  #mustWait: boolean;

  /** What the program has written, and OpenSSL did not want yet. */
  #clearInput: Uint8Array | undefined;
  #writes: Done[] = [];
  #mayAnswer = false;
  #isWriting = false;
  #sending = 0;
  #pendingShutdown: Done | undefined;
  /** Whoever gets the text has something to do before the next part. */
  #isBusy = false;
  #pendingEnd: number | undefined;

  #hasSessionCallbacks = false;
  #isAwaitingSession = false;
  #mayNotResume = false;
  #nextSession = 0;
  #helloState = 0;
  #certState = 0;
  #serverName: string | undefined;
  #protocols: Uint8Array | undefined;
  #hasProtocolCallback = false;
  #hasKeyCallback = false;
  #status: Uint8Array | undefined;
  #name = '';
  /** Instead of OpenSSL, if the browser makes the connection. */
  #detour: Detour | undefined;
  #wantedPlace: [address: string, port: number] = SCRY;

  constructor(below: StreamBase, context: SecureContext, isServer: boolean, mustWait: boolean) {
    super('TLSWRAP');
    this.#below = below;
    this.#context = context;
    this.#isServer = isServer;
    this.#mustWait = mustWait;
    this.#ssl = openssl().run.tls_new(stateOf(context).address, isServer ? 1 : 0);
    if (!this.#ssl) throw cryptoError(takeError(), 'SSL_new');
    owner.own(this, this.#ssl);
    divert(below, {
      onRead: (data) => this.receive(data),
      onEnd: (status) => this.#onEnd(status),
      leadElsewhere: (address, port) => this.#leadElsewhere(address, port),
    });
  }

  // --- The stream itself --------------------------------------------------------------------------------------------------

  get fd(): number { return this.#below.fd; }
  protected override get isEnding(): boolean { return isClosing(this.#below); }
  readStart(): number { return this.#isOver ? 0 : this.#below.readStart(); }
  readStop(): number { return this.#below.readStop(); }

  get writeQueueSize(): number {
    return this.#ssl ? openssl().run.tls_pending(this.#ssl) + this.#sending : 0;
  }

  /** Lets OpenSSL work. What the program throws meanwhile goes on afterwards. */
  #work<T>(act: () => T): T {
    this.#depth++;
    let result: T;
    try {
      result = withConnection(this, act);
    } finally {
      this.#depth--;
      if (!this.#depth && this.#mustFree) this.#free();
    }
    const thrown = this.#thrown;
    if (thrown && !this.#depth) {
      this.#thrown = undefined;
      throw thrown.error;
    }
    return result;
  }

  /** Calls the program while OpenSSL waits for the answer. Nothing may be thrown through its frames. */
  #ask(name: PropertyKey, ...args: unknown[]): unknown {
    const callback = (this as any)[name];
    if (typeof callback !== 'function' || this.#thrown) return undefined;
    try {
      return keepContext(() => AsyncWrap.enter(this, () => callback.apply(this, args)));
    } catch (error) {
      this.#thrown = { error };
      return undefined;
    }
  }

  /** Calls the program at a time when nobody waits for it. */
  #tell(name: string, ...args: unknown[]): void {
    const callback = (this as any)[name];
    if (typeof callback === 'function') AsyncWrap.enter(this, () => callback.apply(this, args));
  }

  // --- Through the browser ---------------------------------------------------------------------------------------------------

  /**
   * Without the bridge, a request goes to Scry. What the browser would leave out or not check as the program wants it
   * does not: that connection fails as any other one, and the person reads that it needs the bridge.
   */
  #leadElsewhere(address: string, port: number): [address: string, port: number] {
    if (this.#isServer || !this.#name || !isPlaceholder(address)) return [address, port];
    const state = stateOf(this.#context!);
    const isUsual = !this.#hasKeyCallback && !state.hasOwnCrl && !openssl().run.context_has_cert(state.address) && trustsUsual(state);
    if (!isUsual) return [address, port];
    this.#detour = new Detour(this.#name, port);
    this.#wantedPlace = [address, port];
    return SCRY;
  }

  #startDetour(): void {
    doSoon(() => {
      if (!this.#ssl) return;
      this.#isEstablished = true;
      this.#tell('onhandshakestart', loopTime());
      this.#tell('onhandshakedone');
    });
  }

  #sendToScry(detour: Detour, data: Uint8Array, done: Done): number {
    let changed;
    try {
      changed = detour.toScry(data);
    } catch (error) {
      knock(...this.#wantedPlace);
      doSoon(() => this.#tell('onerror', error));
      return 1;
    }
    const result = changed.length || !data.length ? writeTo(this.#below, changed, done) : 0;
    if (!result) doSoon(() => done(0));
    return result || 1;
  }

  #deliverParts(text: Uint8Array): void {
    let size;
    for (let at = 0; at < text.length && this.#ssl && !isClosing(this.#below); at += size) {
      size = Math.min(this.mostAtOnce, text.length - at);
      this.deliver(text.subarray(at, at + size));
    }
  }

  // --- From the other side --------------------------------------------------------------------------------------------------

  receive(data: ArrayBufferView): void {
    if (this.#isOver || !this.#ssl || isClosing(this.#below)) return;
    if (this.#detour) return this.#deliverParts(this.#detour.fromScry(bytesOf(data)));
    withBytes(bytesOf(data), (at, size) => openssl().run.tls_receive(this.#ssl, at, size));
    this.#cycle();
  }

  #onEnd(status: number): void {
    if (this.#isOver) return;
    if (this.#detour) {
      this.#deliverParts(this.#detour.rest());
      return this.#end(status);
    }
    // First comes everything that is still there.
    this.#clearOut();
    if (this.#isBusy) this.#pendingEnd = status;
    else this.#end(status);
  }

  #end(status: number): void {
    if (this.#isOver) return;
    if (status === EOF) this.#isOver = true;
    this.deliverEnd(status);
  }

  /** `ClearOut`: gives away what OpenSSL can read. After each part, the program has its turn, as in Node. */
  #clearOut(): void {
    if (this.#isOver || !this.#ssl || this.#isBusy) return;
    const { run } = openssl();
    const text = forgetErrors(() => {
      const at = openssl().allocate(CLEAR_SIZE);
      let count: number;
      try {
        count = this.#work(() => run.SSL_read(this.#ssl, at, CLEAR_SIZE));
        if (count > 0) return openssl().bytes.slice(at, at + count);
      } finally {
        openssl().bytes.fill(0, at, at + CLEAR_SIZE);
        run.free(at);
      }
      return this.#ssl ? this.#readFailure(count) : undefined;
    });
    if (text instanceof Uint8Array) this.#give(text);
    else if (text === Failure.ZeroReturn) this.#end(EOF);
    else if (text) {
      // It may have a last message for the other side about this.
      if (run.tls_pending(this.#ssl)) this.#encOut();
      this.#tell('onerror', text);
    }
  }

  /** Why there is nothing to read. Nothing at all means that more has to come first. */
  #readFailure(result: number): Error | number | undefined {
    const failure = openssl().run.SSL_get_error(this.#ssl, result);
    if (failure === Failure.ZeroReturn) return failure;
    return failure === Failure.Ssl || failure === Failure.Syscall ? connectionError() : undefined;
  }

  #give(text: Uint8Array): void {
    this.#isBusy = true;
    // Whoever takes this part may want to go on with it before the next one. That is why this line comes first.
    continueNext(() => {
      this.#isBusy = false;
      this.#cycle();
      if (this.#isBusy || this.#pendingEnd === undefined) return;
      const status = this.#pendingEnd;
      this.#pendingEnd = undefined;
      this.#end(status);
    });
    this.#deliverParts(text);
  }

  // --- To the other side ------------------------------------------------------------------------------------------------------

  protected accept(data: Uint8Array, done: Done): number {
    if (!this.#ssl) {
      done(EPROTO, 'Write after DestroySSL');
      return EPROTO;
    }
    if (this.#detour) return this.#sendToScry(this.#detour, data, done);
    if (!data.length) return this.#acceptNothing(done);
    this.#writes.push(done);
    if (this.#depth || this.#clearInput) {
      this.#clearInput = join(this.#clearInput, data);
      if (this.#depth) this.#cycleSoon();
      return 1;
    }
    const failure = this.#encrypt(data);
    if (failure) {
      this.#writes.pop();
      return EPROTO;
    }
    // Nobody can be told about the end of a write before it has begun.
    this.#isWriting = true;
    this.#encOut();
    this.#isWriting = false;
    return 1;
  }

  /** The program wants to know when everything is written. If there is nothing, the stream below knows it. */
  #acceptNothing(done: Done): number {
    if (this.#depth) {
      this.#writes.push(done);
      this.#cycleSoon();
      return 1;
    }
    if (!this.#cycles) this.#clearOut();
    if (this.#ssl && openssl().run.tls_pending(this.#ssl)) {
      this.#writes.push(done);
      this.#encOut();
      return 1;
    }
    const result = writeTo(this.#below, new Uint8Array(0), done);
    if (result === 0) doSoon(() => done(0));
    return result === 0 ? 1 : result;
  }

  /** Returns what has gone wrong. What OpenSSL does not take yet waits in `#clearInput`. */
  #encrypt(data: Uint8Array): string | undefined {
    const { run } = openssl();
    return forgetErrors(() => {
      const written = withBytes(data, (at, size) => this.#work(() => run.SSL_write(this.#ssl, at, size)));
      if (written === data.length || !this.#ssl) return undefined;
      const failure = run.SSL_get_error(this.#ssl, written);
      if (failure === Failure.Ssl || failure === Failure.Syscall) return errorPlace();
      this.#clearInput = join(data, this.#clearInput);
      return undefined;
    });
  }

  #clearIn(): void {
    const data = this.#clearInput;
    if (!this.#ssl || !data) return;
    this.#clearInput = undefined;
    const failure = this.#encrypt(data);
    if (failure === undefined) return;
    this.#mayAnswer = true;
    this.#answer(EPROTO, failure);
  }

  /** `EncOut`: sends what OpenSSL has encrypted. One part has to be gone before the next one. */
  #encOut(): void {
    if (this.#sending || this.#isAwaitingSession || this.#mustWait) return;
    if (this.#isEstablished && this.#writes.length) this.#mayAnswer = true;
    if (!this.#ssl) return;
    const data = this.#takeEncrypted();
    if (!data) {
      if (this.#clearInput) return;
      if (this.#isWriting) doSoon(() => this.#answer(0));
      else this.#answer(0);
      return;
    }
    this.#sending = data.length;
    let hasReturned = false;
    const result = writeTo(this.#below, data, (status) => {
      if (hasReturned) this.#afterWrite(status);
      else doSoon(() => this.#afterWrite(status));
    });
    hasReturned = true;
    if (result < 0) this.#answer(result);
    else if (!result) doSoon(() => this.#afterWrite(0));
  }

  #takeEncrypted(): Uint8Array | undefined {
    const { run } = openssl();
    const size = Math.min(run.tls_pending(this.#ssl), MOST_OUT);
    if (!size) return undefined;
    const at = openssl().allocate(size);
    const count = run.tls_send(this.#ssl, at, size);
    const data = openssl().bytes.slice(at, at + Math.max(count, 0));
    run.free(at);
    return data.length ? data : undefined;
  }

  #afterWrite(status: number): void {
    if (!this.#ssl) status = ECANCELED;
    if (status) {
      if (!this.#isShutdown) this.#answer(status);
      return;
    }
    this.#clearIn();
    this.#sending = 0;
    this.#encOut();
  }

  /** `InvokeQueued`: tells the program that its writes are done. */
  #answer(status: number, problem?: string): void {
    if (!this.#mayAnswer) return;
    const writes = this.#writes;
    this.#writes = [];
    for (const done of writes) done(status, problem);
  }

  protected finish(done: Done): number {
    this.#isShutdown = true;
    if (this.#detour) return shutDown(this.#below, done);
    if (this.#depth) {
      this.#pendingShutdown = done;
      this.#cycleSoon();
      return 0;
    }
    if (this.#ssl) {
      const { run } = openssl();
      forgetErrors(() => this.#work(() => {
        if (run.SSL_shutdown(this.#ssl) === 0) run.SSL_shutdown(this.#ssl);
      }));
    }
    this.#encOut();
    return shutDown(this.#below, done);
  }

  /** An end that has come while OpenSSL was at work. */
  #finishLater(): void {
    const done = this.#pendingShutdown;
    if (!done || !this.#ssl || this.#isAwaitingSession || !openssl().run.SSL_is_init_finished(this.#ssl)) return;
    this.#pendingShutdown = undefined;
    const result = this.finish(done);
    if (result) done(result);
  }

  // --- Going on ------------------------------------------------------------------------------------------------------------------

  #cycle(): void {
    if (!this.#cycles && this.#depth) return this.#cycleSoon();
    if (++this.#cycles > 1) return;
    try {
      for (; this.#cycles > 0; this.#cycles--) {
        this.#clearIn();
        this.#clearOut();
        this.#clearIn();
        this.#finishLater();
        this.#encOut();
      }
    } finally {
      this.#cycles = 0;
    }
  }

  #cycleSoon(): void {
    if (this.#isCycleComing) return;
    this.#isCycleComing = true;
    doSoon(() => {
      this.#isCycleComing = false;
      if (this.#ssl) this.#cycle();
    });
  }

  start(): void {
    if (this.#detour) return this.#startDetour();
    this.#clearOut();
    this.#encOut();
  }

  writesIssuedByPrevListenerDone(): void {
    this.#mustWait = false;
    this.#encOut();
  }

  destroySSL(): void {
    if (!this.#ssl) return;
    this.#mayAnswer = true;
    this.#answer(ECANCELED, 'Canceled because of SSL destruction');
    const shutdown = this.#pendingShutdown;
    this.#pendingShutdown = undefined;
    shutdown?.(ECANCELED);
    if (!this.#ssl) return;
    owner.disown(this);
    divert(this.#below, undefined);
    if (this.#depth) this.#mustFree = true;
    else this.#free();
    this.#clearInput = undefined;
  }

  #free(): void {
    const { run } = openssl();
    run.SSL_free(this.#ssl);
    if (this.#nextSession) run.SSL_SESSION_free(this.#nextSession);
    if (this.#store) run.X509_STORE_free(this.#store);
    this.#ssl = this.#nextSession = this.#store = 0;
    this.#mustFree = false;
    this.#context = this.#trust = undefined;
  }

  // --- What OpenSSL asks ------------------------------------------------------------------------------------------------------------

  onHandshake(isDone: boolean): void {
    if (!isDone) return void this.#ask('onhandshakestart', loopTime());
    this.#isEstablished = true;
    this.#ask('onhandshakedone');
  }

  onHello(serverName: string, sessionId: Uint8Array, hasTicket: boolean): number {
    if (!this.#pinServerName(serverName)) return -1;
    if (!this.#hasSessionCallbacks || this.#helloState === 2) return 1;
    if (!this.#helloState) {
      this.#helloState = 1;
      doSoon(() => {
        if (this.#ssl) this.#tell('onclienthello', { sessionId: asBuffer(sessionId), tlsTicket: hasTicket });
      });
    }
    return 0;
  }

  /**
   * The first message decides for which host a connection is, because the settings were chosen for that one. A session
   * can only go on for the same host.
   */
  #pinServerName(name: string): boolean {
    if (this.#serverName !== undefined) return name === this.#serverName;
    this.#serverName = name;
    if (name) {
      const socket = (this as any)[symbols.owner_symbol!];
      if (socket) socket.servername = name;
    }
    const { run } = openssl();
    const id = stateOf(this.#context!).sessionIdContext;
    if (!id.length) {
      // Nobody could tell sessions apart in which a client has said who it is.
      if (run.tls_asks(this.#ssl) || this.#hasKeyCallback) {
        run.tls_no_tickets(this.#ssl);
        this.#mayNotResume = true;
      }
      return true;
    }
    const digest = makeDigest('sha256')!;
    digest.update(id);
    digest.update(encode(`\0${name}`));
    return withBytes(digest.digest(), (at, size) => run.SSL_set_session_id_context(this.#ssl, at, size)) === 1;
  }

  onCertificate(serverName: string | undefined, wantsStatus: boolean): number {
    if (!this.#certState) return 1;
    if (this.#certState === 1) {
      this.#certState = 2;
      doSoon(() => {
        if (this.#ssl) this.#tell('oncertcb', { servername: serverName ?? '', OCSPRequest: wantsStatus });
      });
    }
    return -1;
  }

  onSession(session: number): void {
    if (!this.#hasSessionCallbacks) return;
    const { run } = openssl();
    const data = buffer(run.session_bytes(session));
    if (!data || data.length > MOST_SESSION) return;
    if (this.#isServer) this.#isAwaitingSession = true;
    this.#ask('onnewsession', buffer(run.session_id(session)), data);
  }

  onResume(): number {
    if (this.#mayNotResume) return 0;
    const session = this.#nextSession;
    this.#nextSession = 0;
    return session;
  }

  onProtocol(list: number, size: number): number {
    if (this.#hasProtocolCallback) {
      const answer = this.#ask('ALPNCallback', asBuffer(openssl().bytes.slice(list, list + size)));
      return typeof answer === 'number' ? answer : -2;
    }
    if (!this.#protocols?.length) return -1;
    return withBytes(this.#protocols, (at, ownSize) => openssl().run.tls_common_protocol(at, ownSize, list, size));
  }

  onStatus(): number {
    const { run } = openssl();
    if (!this.#isServer) {
      this.#ask('onocspresponse', buffer(run.tls_status(this.#ssl)) ?? null);
      return 1;
    }
    const status = this.#status;
    if (!status) return 3; // SSL_TLSEXT_ERR_NOACK
    withBytes(status, (at, size) => run.tls_set_status(this.#ssl, at, size));
    this.#status = undefined;
    return 0;
  }

  onSecretLine(line: string): void {
    this.#ask('onkeylog', asBuffer(encode(`${line}\n`)));
  }

  onServerKey(identity: number, most: number): Uint8Array | undefined {
    const text = this.#identity(identity);
    if (text === undefined) return undefined;
    const key = this.#ask(symbols.onpskexchange!, text, most);
    return ArrayBuffer.isView(key) ? bytesOf(key) : undefined;
  }

  onClientKey(hint: number, most: number, mostIdentity: number): { key: Uint8Array; identity: Uint8Array } | undefined {
    const text = hint ? this.#identity(hint) : null;
    if (text === undefined) return undefined;
    const answer = this.#ask(symbols.onpskexchange!, text, most, mostIdentity) as { psk?: unknown; identity?: unknown } | undefined;
    const { psk, identity } = answer ?? {};
    return ArrayBuffer.isView(psk) && typeof identity === 'string' ? { key: bytesOf(psk), identity: encode(identity) } : undefined;
  }

  /** A name that is no text fits to no key. */
  #identity(at: number): string | undefined {
    const { bytes } = openssl();
    const end = bytes.indexOf(0, at);
    const text = decodeUtf8(bytes, at, end);
    const again = encode(text);
    return again.length === end - at && again.every((byte, index) => byte === bytes[at + index]) ? text : undefined;
  }

  // --- What the program sets ------------------------------------------------------------------------------------------------------------

  setVerifyMode(asks: boolean, insists: boolean): void {
    // A client asks nothing here. It looks at the certificate after the handshake.
    openssl().run.tls_set_verify(this.#ssl, this.#isServer && asks ? 1 : 0, insists ? 1 : 0);
  }

  enableSessionCallbacks(): void { this.#hasSessionCallbacks = true; }
  enableKeylogCallback(): void { openssl().run.context_tell_secrets(stateOf(this.#context!).address); }
  /** OpenSSL is built without what would write all messages to the terminal. */
  enableTrace(): void {}
  enableCertCb(): void { this.#certState = 1; }
  enableALPNCb(): void {
    this.#hasProtocolCallback = true;
    openssl().run.tls_choose_protocol(this.#ssl);
  }

  setServername(name: string): void {
    this.#name = name;
    withText(name, (at) => openssl().run.tls_set_name(this.#ssl, at));
  }

  setALPNProtocols(protocols: ArrayBufferView): void {
    const { run } = openssl();
    if (this.#isServer) {
      this.#protocols = bytesOf(protocols).slice();
      run.tls_choose_protocol(this.#ssl);
    } else {
      withBytes(bytesOf(protocols), (at, size) => run.SSL_set_alpn_protos(this.#ssl, at, size));
    }
  }

  setMaxSendFragment(size: number): number { return openssl().run.tls_set_most(this.#ssl, size); }

  enablePskCallback(): void {
    this.#hasKeyCallback = true;
    openssl().run.tls_use_keys(this.#ssl);
  }

  setPskIdentityHint(hint: string): void {
    if (withText(hint, (at) => openssl().run.SSL_use_psk_identity_hint(this.#ssl, at))) return;
    this.#tell('onerror', codedError(Error, 'ERR_TLS_PSK_SET_IDENTITY_HINT_FAILED', 'Failed to set PSK identity hint'));
  }

  setSession(session: ArrayBufferView): void {
    const { run } = openssl();
    const parsed = withBytes(bytesOf(session), (at, size) => run.session_parse(at, size));
    if (!parsed) return;
    const isSet = run.SSL_set_session(this.#ssl, parsed);
    run.SSL_SESSION_free(parsed);
    if (!isSet) throw new Error('SSL_set_session error');
  }

  loadSession(session: unknown): void {
    if (!ArrayBuffer.isView(session)) return;
    const { run } = openssl();
    if (this.#nextSession) run.SSL_SESSION_free(this.#nextSession);
    this.#nextSession = withBytes(bytesOf(session), (at, size) => run.session_parse(at, size));
  }

  clientHelloDone(): void {
    this.#helloState = 2;
    this.#cycle();
  }

  newSessionDone(): void {
    this.#isAwaitingSession = false;
    this.#cycle();
  }

  certCbDone(): void {
    const context = (this as any).sni_context as unknown;
    if (isContext(context)) {
      if (!this.#useContext(context, false)) throw cryptoError(takeError(), 'CertCbDone');
    } else if (typeof context === 'object' && context !== null) {
      return this.#tell('onerror', new TypeError('Invalid SNI context'));
    }
    this.#certState = 0;
    this.#cycle();
  }

  setKeyCert(context: unknown): void {
    if (!this.#isServer) return;
    if (!isContext(context)) throw new TypeError('Must give a SecureContext as first argument');
    if (!this.#useContext(context, true)) throw cryptoError(takeError(), 'SetKeyCert');
  }

  /** `UseSecureContext`: takes from other settings what they have, now that the host is known. */
  #useContext(context: SecureContext, mustHave: boolean): boolean {
    const { run } = openssl();
    const state = stateOf(context);
    const hasCert = run.context_has_cert(state.address) !== 0;
    if (!hasCert && !state.hasOwnCa && !state.hasOwnCrl) return !mustHave;
    if (hasCert && !run.tls_use_cert(this.#ssl, state.address)) return false;
    if (hasCert || state.hasOwnCa) {
      if (run.tls_use_store(this.#ssl, run.context_store(state.address)) !== 1) return false;
      run.tls_use_client_names(this.#ssl, state.address);
      this.#trust = state;
      if (this.#store) run.X509_STORE_free(this.#store);
      this.#store = 0;
      return true;
    }
    // Only a list of certificates that are not valid any more: it belongs to whom we trust already.
    const source = this.#store || (this.#trust ? run.context_store(this.#trust.address) : run.tls_store(this.#ssl));
    const store = run.store_with_lists(source, state.address);
    if (!store || run.tls_use_store(this.#ssl, store) !== 1) return false;
    if (this.#store) run.X509_STORE_free(this.#store);
    this.#store = store;
    return true;
  }

  setOCSPResponse(status: ArrayBufferView): void { this.#status = bytesOf(status).slice(); }
  requestOCSP(): void { openssl().run.tls_ask_status(this.#ssl); }

  renegotiate(): void {
    clearErrors(() => {
      if (openssl().run.SSL_renegotiate(this.#ssl) !== 1) throw cryptoError(takeError());
    });
  }

  // --- What the program wants to know ------------------------------------------------------------------------------------------------------

  getServername(): string | false { return constantText(openssl().run.SSL_get_servername(this.#ssl, 0)) ?? false; }
  getProtocol(): string | null { return this.#detour ? null : constantText(openssl().run.SSL_get_version(this.#ssl))!; }
  isSessionReused(): boolean { return openssl().run.SSL_session_reused(this.#ssl) !== 0; }
  getFinished(): unknown { return buffer(openssl().run.tls_finished(this.#ssl, 0)); }
  getPeerFinished(): unknown { return buffer(openssl().run.tls_finished(this.#ssl, 1)); }
  getSession(): unknown { return buffer(openssl().run.session_bytes(openssl().run.SSL_get_session(this.#ssl))); }
  getTLSTicket(): unknown { return buffer(openssl().run.tls_ticket(this.#ssl)); }

  verifyError(): Error | null {
    // The browser gives no answer from a site whose certificate is not good.
    if (this.#detour) return null;
    const verdict = openssl().run.tls_verdict(this.#ssl);
    // Without a certificate, Node says that there is no issuer.
    return verdict ? verdictError(verdict < 0 ? NO_ISSUER : verdict) : null;
  }

  getALPNNegotiatedProtocol(): string | false { return asLatin1(takeBytes(openssl().run.tls_protocol(this.#ssl))!) || false; }

  getCipher(): object | undefined {
    const [name, standardName, version] = [0, 1, 2].map((which) => constantText(openssl().run.tls_cipher(this.#ssl, which)));
    return name === undefined ? undefined : { name, standardName, version };
  }

  getEphemeralKeyInfo(): object | null {
    if (this.#isServer) return null;
    return clearErrors(() => this.#describeSharedKey());
  }

  #describeSharedKey(): object {
    const { run } = openssl();
    const most = 80;
    const at = openssl().allocate(most);
    const size = run.tls_shared_key(this.#ssl, at, most);
    const name = openssl().textAt(at);
    run.free(at);
    if (size) return name ? { type: 'ECDH', name, size } : { type: 'DH', name: undefined, size };
    const group = constantText(run.SSL_get0_group_name(this.#ssl));
    return group === undefined ? { type: undefined, name: undefined, size: undefined } : { type: 'TLSGroup', name: group, size: undefined };
  }

  getSharedSigalgs(): string[] {
    const parts = takeParts(openssl().run.tls_signatures(this.#ssl))!.map((part) => asLatin1(part!));
    return Array.from({ length: parts.length / 2 }, (_, index) => `${parts[2 * index]}+${parts[2 * index + 1]}`);
  }

  exportKeyingMaterial(size: number, label: string, context?: ArrayBufferView): Uint8Array {
    const { run } = openssl();
    const at = openssl().allocate(size);
    const from = (contextAt: number, contextSize: number, isThere: number) => {
      const name = encode(label);
      return withBytes(name, (labelAt) =>
        run.SSL_export_keying_material(this.#ssl, at, size, labelAt, name.length, contextAt, contextSize, isThere));
    };
    const result = context ? withBytes(bytesOf(context), (contextAt, contextSize) => from(contextAt, contextSize, 1)) : from(0, 0, 0);
    const material = asBuffer(openssl().bytes.slice(at, at + size));
    openssl().bytes.fill(0, at, at + size);
    run.free(at);
    if (result !== 1) throw cryptoError(takeError(), 'SSL_export_keying_material');
    return material;
  }

  // --- Certificates ----------------------------------------------------------------------------------------------------------------------------

  getCertificate(): unknown {
    const cert = openssl().run.SSL_get_certificate(this.#ssl);
    return cert ? toObject(cert) : undefined;
  }

  getX509Certificate(): unknown {
    const cert = openssl().run.SSL_get_certificate(this.#ssl);
    if (!cert) return undefined;
    openssl().run.X509_up_ref(cert);
    return new NativeX509Certificate(cert);
  }

  hasPeerCertificate(): boolean {
    const cert = openssl().run.tls_peer_cert(this.#ssl, 0);
    if (cert) openssl().run.X509_free(cert);
    return cert !== 0;
  }

  /** What the other side has shown: its own certificate and those that it stands on. The caller has to free them. */
  #peerCerts(): number[] {
    const certs: number[] = [];
    for (let cert; (cert = openssl().run.tls_peer_cert(this.#ssl, certs.length));) certs.push(cert);
    return certs;
  }

  getPeerX509Certificate(): unknown {
    // Each one takes its certificate over.
    return clearErrors(() => this.#peerCerts().reduceRight<NativeX509Certificate | undefined>(
      (issuer, cert) => new NativeX509Certificate(cert, issuer), undefined));
  }

  getPeerCertificate(isDetailed?: boolean): unknown {
    if (this.#detour) return checkedByBrowser;
    const { run } = openssl();
    return clearErrors(() => {
      const certs = this.#peerCerts();
      try {
        const [first] = certs;
        if (!first) return undefined;
        return isDetailed ? this.#describeChain(certs) : toObject(first);
      } finally {
        for (const cert of certs) run.X509_free(cert);
      }
    });
  }

  /** `AddIssuerChainToObject` and `GetLastIssuedCert`: from each certificate to the one that has issued it. */
  #describeChain(certs: number[]): object {
    const { run } = openssl();
    let [cert, ...others] = certs as [number, ...number[]];
    const result = toObject(cert);
    let last = result;
    for (;;) {
      const index = others.findIndex((other) => run.cert_is_issued_by(cert, other));
      if (index < 0) break;
      [cert] = others.splice(index, 1) as [number];
      last = last.issuerCertificate = toObject(cert);
    }
    const found: number[] = [];
    while (!run.cert_is_issued_by(cert, cert)) {
      const issuer = run.tls_find_issuer(this.#ssl, cert);
      if (!issuer) break;
      found.push(issuer);
      last = last.issuerCertificate = toObject(issuer);
      if (issuer === cert) break;
      cert = issuer;
    }
    if (run.cert_is_issued_by(cert, cert)) last.issuerCertificate = last;
    for (const issuer of found) run.X509_free(issuer);
    return result;
  }
}

function join(first: Uint8Array | undefined, second: Uint8Array | undefined): Uint8Array {
  if (!first?.length) return second?.slice() ?? new Uint8Array(0);
  if (!second?.length) return first.slice();
  const all = new Uint8Array(first.length + second.length);
  all.set(first);
  all.set(second, first.length);
  return all;
}

export const makeTlsWrap = () => ({
  HAVE_SSL_TRACE: 0,
  checkedByBrowser,
  TLSWrap,
  wrap: (stream: StreamBase, context: SecureContext, isServer: boolean, mustWait: boolean) => new TLSWrap(stream, context, isServer, mustWait),
});
