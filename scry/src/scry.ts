// Core Scry proxy running inside a worker of a Manifest V3 Chrome extension.
// Interface: one stream of plain bytes in, one stream of plain bytes out per connection.
// Never sends browser cookies or logins; never logs request/response contents;
// refuses private/link-local/loopback targets unless explicitly allowed;
// fails direct HTTPS (TLS/CONNECT) immediately with a clear error for cauldron-bridge.

import { checkStaticAddress, isExplicitlyAllowedLocal, isNonPublicIp, type AddressPolicy } from './address.ts';
import {
  BadRequest,
  CONTINUE,
  RequestReader,
  bytes,
  connectionHeaders,
  getHeader,
  keepsAlive,
  withoutHeaders,
  writeResponse,
  type Header,
  type RequestHead,
} from './http.ts';
import { detectIndexRewrite, mightRewriteIndex, parseScryTarget, rewriteIndexBody, rewriteLocation } from './rewrite.ts';
import { TLS_ACCESS_DENIED_ALERT, extractTlsSni, isTlsClientHello } from './tls.ts';

export interface ByteStreamConnection {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Optional metadata supplied by wci / the container relay (e.g. port 80 vs 443). */
  destination?: { host?: string; port?: number };
  /** Hears about this connection only. `ScryOptions.onEvent` hears about all of them. */
  onEvent?: (event: ScryEvent) => void;
}

export interface DnrHeaderOp {
  header: string;
  operation: 'set' | 'remove';
  value?: string;
}

export interface WebRequestMeta {
  statusCode?: number;
  statusLine?: string;
  responseHeaders?: Header[];
  redirectUrl?: string;
  ip?: string;
  error?: string;
}

/** The extension's service worker, which makes the requests. Only there, Chrome shows what `fetch` hides: see src/extension. */
export interface ExtensionHelper {
  fetch(request: HelpedRequest): Promise<Upstream>;
}

export interface HelpedRequest {
  method: string;
  url: string;
  /** What `fetch` takes. All other headers need rules. */
  headers: Header[];
  requestRules: DnrHeaderOp[];
  responseRules: DnrHeaderOp[];
  body?: Uint8Array<ArrayBuffer> | Blob;
  /** The site may be on this PC or in the local network. */
  allowLocal: boolean;
}

/** Without a response, the request failed. */
export interface Upstream {
  /** A `Response`, or as much of one as Scry needs. */
  response?: Pick<Response, 'type' | 'status' | 'statusText' | 'headers' | 'body'>;
  /** What the browser hides from `fetch`. A web page does not get it. */
  meta?: WebRequestMeta;
}

/**
 * Metadata-only diagnostic event. NEVER contains headers, cookies, auth, URL query strings,
 * or request/response bodies.
 */
export type ScryEvent =
  | { kind: 'direct-https'; mechanism: 'tls' | 'connect' | 'port'; host: string; port: number; message: string }
  | { kind: 'blocked-address'; reason: 'static' | 'resolved-local' | 'redirect-local'; host: string }
  /** Only on a web page: the site can be reached, but does not let pages read this. */
  | { kind: 'site-refuses'; host: string }
  | { kind: 'connection-error'; code: string };

export interface ScryOptions {
  addressPolicy?: AddressPolicy;
  /** Additional hostnames treated as npm registries for JSON packument rewriting. */
  npmHosts?: readonly string[];
  /** Maximum buffered request body size in bytes (default 256 MiB). */
  maxRequestBodyBytes?: number;
  /** An index that is larger passes through with its links as they are (default 64 MiB). */
  maxIndexBytes?: number;
  /** Metadata-only event hook (e.g. for Cauldron UI to suggest cauldron-bridge). */
  onEvent?: (event: ScryEvent) => void;
}

// Headers managed by DNR (forbidden in Fetch API or synthesized by Chrome).
const DNR_MANAGED_REQUEST_HEADERS = new Set([
  'user-agent',
  'cookie',
  'referer',
  'origin',
  'accept-encoding',
  'accept-language',
  'host',
  'content-length',
  'expect',
]);

// Synthetic Chrome headers to strip unless the container tool sent them.
const CHROME_SYNTHETIC_HEADERS = [
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'accept-language',
];

/**
 * On a web page, any other header makes the browser ask the site for permission
 * first, and most sites do not answer that. They only save time, except for the
 * login, which a program needs.
 */
const PAGE_REQUEST_HEADERS = new Set(['accept', 'accept-language', 'authorization', 'content-type', 'range']);

const DEFAULT_MAX_BODY = 256 * 1024 * 1024;
/** Any site can say that it sends an index, and then send forever. */
const DEFAULT_MAX_INDEX = 64 * 1024 * 1024;
const SMALL_BODY_THRESHOLD = 4 * 1024 * 1024;

export type ScryFetchInit = RequestInit & {
  targetAddressSpace?: 'public' | 'local' | 'loopback';
};

interface UpstreamRequest {
  method: string;
  url: URL;
  headers: Header[];
  /** From a name and password in the address. */
  embeddedAuth: string | undefined;
  body: Uint8Array<ArrayBuffer> | Blob | undefined;
  allowLocal: boolean;
}

export class Scry {
  readonly #helper: ExtensionHelper | null;
  #addressPolicy: AddressPolicy;
  readonly #npmHosts: Set<string>;
  readonly #maxRequestBodyBytes: number;
  readonly #maxIndexBytes: number;
  readonly #onEvent?: (event: ScryEvent) => void;

  /**
   * Without a helper, Scry runs on an ordinary web page. It then only reaches
   * sites that let pages read from them, such as the npm registry and PyPI. The
   * browser follows redirects itself, and does not tell about cookies.
   */
  constructor(helper: ExtensionHelper | null, options: ScryOptions = {}) {
    this.#helper = helper;
    this.#addressPolicy = options.addressPolicy ?? {};
    this.#npmHosts = new Set(['registry.npmjs.org', ...(options.npmHosts ?? []).map((h) => h.toLowerCase())]);
    this.#maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_BODY;
    this.#maxIndexBytes = options.maxIndexBytes ?? DEFAULT_MAX_INDEX;
    this.#onEvent = options.onEvent;
  }

  setAddressPolicy(policy: AddressPolicy): void {
    this.#addressPolicy = policy;
  }

  async handleConnection(conn: ByteStreamConnection): Promise<void> {
    const tell = (event: ScryEvent): void => {
      conn.onEvent?.(event);
      this.#onEvent?.(event);
    };
    const writer = conn.writable.getWriter();
    const firstReader = conn.readable.getReader();

    try {
      const first = await firstReader.read();
      if (first.done || !first.value || first.value.length === 0) {
        await writer.close().catch(() => {});
        return;
      }

      // Immediate detection of raw TLS ClientHello (direct HTTPS attempt).
      if (isTlsClientHello(first.value)) {
        const sni = extractTlsSni(first.value);
        const host = sni ?? conn.destination?.host ?? 'unknown';
        const port = conn.destination?.port ?? 443;
        const message = `This app tried to reach ${host}:${port} over direct HTTPS. Turn on cauldron-bridge to allow it.`;
        tell({ kind: 'direct-https', mechanism: 'tls', host, port, message });
        await writer.write(TLS_ACCESS_DENIED_ALERT).catch(() => {});
        await writer.close().catch(() => {});
        await firstReader.cancel().catch(() => {});
        return;
      }

      // If destination port is explicitly non-80 (e.g. 443) and not HTTP, refuse immediately.
      if (conn.destination?.port !== undefined && conn.destination.port !== 80) {
        const host = conn.destination.host ?? 'unknown';
        const port = conn.destination.port;
        const message = `This app tried to connect to ${host}:${port}. Turn on cauldron-bridge to allow non-HTTP ports.`;
        tell({ kind: 'direct-https', mechanism: 'port', host, port, message });
        await writer.close().catch(() => {});
        await firstReader.cancel().catch(() => {});
        return;
      }

      // Reconstruct ReadableStream with the peeked first chunk prepended.
      let pushedFirst = false;
      const replayed = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!pushedFirst) {
            pushedFirst = true;
            controller.enqueue(first.value);
            return;
          }
          const next = await firstReader.read();
          if (next.done) {
            controller.close();
          } else {
            controller.enqueue(next.value);
          }
        },
        async cancel(reason) {
          await firstReader.cancel(reason).catch(() => {});
        },
      });

      const reader = new RequestReader(replayed);
      try {
        while (true) {
          let request: RequestHead | undefined;
          try {
            request = await reader.next();
          } catch (err) {
            if (err instanceof BadRequest) {
              await this.#writeTextError(writer, { method: 'GET', target: '/', minorVersion: 1, headers: [] }, err.status, statusReason(err.status), err.message, undefined, false);
              return;
            }
            throw err;
          }
          if (!request) break;

          const keepAlive = await this.#handleHttpRequest(request, reader, writer, tell);
          if (!keepAlive) break;
        }
      } finally {
        await reader.cancel();
      }
      await writer.close().catch(() => {});
    } catch {
      tell({ kind: 'connection-error', code: 'stream-error' });
      await writer.abort().catch(() => {});
      await firstReader.cancel().catch(() => {});
    } finally {
      writer.releaseLock();
    }
  }

  async #handleHttpRequest(
    request: RequestHead,
    reader: RequestReader,
    writer: WritableStreamDefaultWriter<Uint8Array>,
    tell: (event: ScryEvent) => void,
  ): Promise<boolean> {
    const wantKeepAlive = keepsAlive(request);
    const parsed = parseScryTarget(request, Boolean(this.#addressPolicy.allowAllLocal || this.#addressPolicy.allowLocalHosts?.size));

    if (parsed.kind === 'connect') {
      const host = parsed.target.replace(/:\d+$/, '');
      const portMatch = parsed.target.match(/:(\d+)$/);
      const port = portMatch ? Number(portMatch[1]) : 443;
      const message = `Scry cannot proxy encrypted HTTPS (CONNECT ${parsed.target}). Use http://scry/https/<host>/<path> or turn on cauldron-bridge to allow direct HTTPS.`;
      tell({ kind: 'direct-https', mechanism: 'connect', host, port, message });
      await this.#writeTextError(
        writer,
        request,
        403,
        'Forbidden',
        message,
        [['X-Scry-Error', 'direct-https-unsupported']],
        false,
      );
      return false;
    }

    if (parsed.kind === 'error') {
      await this.#writeTextError(writer, request, parsed.status, statusReason(parsed.status), parsed.message, undefined, false);
      return false;
    }

    const { url: upstreamUrl, viaScryPrefix, embeddedAuth } = parsed;
    const staticBlock = checkStaticAddress(upstreamUrl, this.#addressPolicy);
    if (staticBlock !== undefined) {
      tell({ kind: 'blocked-address', reason: 'static', host: upstreamUrl.hostname });
      await this.#writeTextError(
        writer,
        request,
        403,
        'Forbidden',
        `Scry refused connection to ${staticBlock}.`,
        [['X-Scry-Error', 'local-address-blocked']],
        false,
      );
      return false;
    }

    // Handle Expect: 100-continue (used by git push / libcurl for POST > 1 KB).
    const expect = getHeader(request.headers, 'expect');
    if (expect && expect.toLowerCase() === '100-continue') {
      await writer.write(CONTINUE);
    }

    // Read request body (if any).
    let bodyIterable: AsyncIterable<Uint8Array<ArrayBuffer>> | undefined;
    try {
      bodyIterable = reader.body(request);
    } catch (err) {
      if (err instanceof BadRequest) {
        await this.#writeTextError(writer, request, err.status, statusReason(err.status), err.message, undefined, false);
        return false;
      }
      throw err;
    }

    let requestBody: Uint8Array<ArrayBuffer> | Blob | undefined;
    if (bodyIterable) {
      try {
        requestBody = await this.#collectBody(bodyIterable);
      } catch (err) {
        const status = err instanceof BadRequest ? err.status : 413;
        const msg = err instanceof Error ? err.message : 'Request body error';
        await this.#writeTextError(writer, request, status, statusReason(status), msg, undefined, false);
        return false;
      }
    }

    const method = request.method.toUpperCase();
    const allowLocal = isExplicitlyAllowedLocal(upstreamUrl, this.#addressPolicy);
    const hopByHop = connectionHeaders(request.headers);
    const filteredHeaders = withoutHeaders(request.headers, hopByHop);

    const wanted: UpstreamRequest = { method, url: upstreamUrl, headers: filteredHeaders, embeddedAuth, body: requestBody, allowLocal };
    const { response, meta } = this.#helper ? await this.#fetchInExtension(this.#helper, wanted) : await fetchOnPage(wanted);

    if (!response) {
      if (meta?.error === 'net::ERR_FAILED' && meta?.ip && isNonPublicIp(meta.ip) && !allowLocal) {
        tell({ kind: 'blocked-address', reason: 'resolved-local', host: upstreamUrl.hostname });
        await this.#writeTextError(
          writer,
          request,
          403,
          'Forbidden',
          'Scry refused connection because the host resolved to a private or loopback address.',
          [['X-Scry-Error', 'local-address-blocked']],
          wantKeepAlive,
        );
        return wantKeepAlive;
      }
      if (!this.#helper && (await isReachable(upstreamUrl))) {
        tell({ kind: 'site-refuses', host: upstreamUrl.hostname });
        await this.#writeTextError(
          writer,
          request,
          502,
          'Bad Gateway',
          `${upstreamUrl.hostname} does not let web pages read this. Turn on cauldron-bridge to reach it.`,
          [['X-Scry-Error', 'site-refuses']],
          wantKeepAlive,
        );
        return wantKeepAlive;
      }
      const errCode = meta?.error ?? 'FETCH_FAILED';
      await this.#writeTextError(
        writer,
        request,
        502,
        'Bad Gateway',
        `Scry could not reach upstream server (${errCode}).`,
        [['X-Scry-Error', 'upstream-failed']],
        wantKeepAlive,
      );
      return wantKeepAlive;
    }

    // Redirect (redirect: 'manual' produces status=0, type='opaqueredirect').
    if (response.type === 'opaqueredirect' || response.status === 0) {
      const status = meta?.statusCode ?? 302;
      const reason = parseStatusReason(meta?.statusLine) ?? statusReason(status);
      const rawHeaders: Header[] = meta?.responseHeaders ? [...meta.responseHeaders] : [];

      // Inspect and rewrite Location header.
      const locValue = getHeader(rawHeaders, 'location') ?? meta?.redirectUrl;
      const outHeaders: Header[] = [];
      for (const [name, value] of rawHeaders) {
        const lower = name.toLowerCase();
        // Body is stripped on opaqueredirect, so omit Content-Length / Content-Encoding
        // and let writeResponse emit Content-Length: 0.
        if (lower === 'content-length' || lower === 'content-encoding' || lower === 'location') continue;
        outHeaders.push([name, value]);
      }

      if (locValue) {
        const rewritten = rewriteLocation(locValue, upstreamUrl, viaScryPrefix);
        if ('error' in rewritten) {
          tell({ kind: 'blocked-address', reason: 'redirect-local', host: upstreamUrl.hostname });
          await this.#writeTextError(
            writer,
            request,
            403,
            'Forbidden',
            rewritten.error,
            [['X-Scry-Error', 'local-address-blocked']],
            wantKeepAlive,
          );
          return wantKeepAlive;
        }
        const locBlock = checkStaticAddress(rewritten.resolvedUrl, this.#addressPolicy);
        if (locBlock !== undefined) {
          tell({ kind: 'blocked-address', reason: 'redirect-local', host: rewritten.resolvedUrl.hostname });
          await this.#writeTextError(
            writer,
            request,
            403,
            'Forbidden',
            `Scry refused redirect to ${locBlock}.`,
            [['X-Scry-Error', 'local-address-blocked']],
            wantKeepAlive,
          );
          return wantKeepAlive;
        }
        outHeaders.push(['Location', rewritten.rewritten]);
      }

      return writeResponse(writer, request, { status, reason, headers: outHeaders }, new Uint8Array(0), wantKeepAlive);
    }

    // Normal response: prefer full headers from webRequest (preserves Set-Cookie,
    // original Content-Encoding, original Content-Length, and wire header casing).
    const status = meta?.statusCode ?? response.status;
    const reason = parseStatusReason(meta?.statusLine) ?? (response.statusText || statusReason(status));
    const responseHeaders: Header[] = meta?.responseHeaders
      ? [...meta.responseHeaders]
      : pageResponseHeaders(response, method);

    const contentType = getHeader(responseHeaders, 'content-type');
    const rewriteKind =
      method !== 'HEAD' && status >= 200 && status < 300
        ? detectIndexRewrite(upstreamUrl, contentType, this.#npmHosts)
        : null;

    if (rewriteKind && response.body) {
      const contentEncoding = (getHeader(responseHeaders, 'content-encoding') ?? '').trim().toLowerCase();
      const decoded = await this.#readAndDecompress(response.body, contentEncoding);
      if (decoded !== null) {
        const out =
          decoded instanceof Uint8Array
            ? new TextEncoder().encode(rewriteIndexBody(rewriteKind, new TextDecoder('utf-8').decode(decoded)))
            : decoded;
        const cleanHeaders = responseHeaders.filter(([n]) => {
          const l = n.toLowerCase();
          return l !== 'content-length' && l !== 'content-encoding' && l !== 'content-md5';
        });
        return writeResponse(writer, request, { status, reason, headers: cleanHeaders }, out, wantKeepAlive);
      }
      // If encoding wasn't supported for decompression, fall through? Body already consumed, so shouldn't happen
      // because mightRewriteIndex stripped unsupported encodings from Accept-Encoding.
    }

    return writeResponse(writer, request, { status, reason, headers: responseHeaders }, response.body, wantKeepAlive);
  }

  /** Fetches with everything that the program sent, and learns everything that the server answered. */
  async #fetchInExtension(
    helper: ExtensionHelper,
    { method, url, headers, embeddedAuth, body, allowLocal }: UpstreamRequest,
  ): Promise<Upstream> {
    const mayRewrite = mightRewriteIndex(url, getHeader(headers, 'accept'), this.#npmHosts);

    // Build Fetch headers and per-request DNR header rules.
    const fetchHeaders = new Headers();
    const dnrReqOps: DnrHeaderOp[] = [];
    const seenDnr = new Set<string>();

    for (const [name, value] of headers) {
      const lower = name.toLowerCase();
      if (lower === 'host' || lower === 'content-length' || lower === 'expect') continue;
      if (DNR_MANAGED_REQUEST_HEADERS.has(lower)) {
        seenDnr.add(lower);
        if (lower === 'accept-encoding' && mayRewrite) {
          const safeEnc = filterSupportedEncodings(value);
          if (safeEnc) dnrReqOps.push({ header: 'accept-encoding', operation: 'set', value: safeEnc });
          else dnrReqOps.push({ header: 'accept-encoding', operation: 'remove' });
        } else {
          dnrReqOps.push({ header: lower, operation: 'set', value });
        }
        continue;
      }
      try {
        fetchHeaders.append(name, value);
      } catch {
        // Ignore headers rejected by Fetch Headers API; handle critical ones via DNR if needed.
      }
    }

    // Remove Chrome synthetic headers and any DNR-managed header the tool didn't send.
    if (embeddedAuth && !fetchHeaders.has('authorization')) {
      fetchHeaders.set('Authorization', embeddedAuth);
    }
    if (!seenDnr.has('origin')) dnrReqOps.push({ header: 'origin', operation: 'remove' });
    if (!seenDnr.has('accept-encoding')) dnrReqOps.push({ header: 'accept-encoding', operation: 'remove' });
    if (!seenDnr.has('referer')) dnrReqOps.push({ header: 'referer', operation: 'remove' });
    for (const synth of CHROME_SYNTHETIC_HEADERS) {
      if (!seenDnr.has(synth)) dnrReqOps.push({ header: synth, operation: 'remove' });
    }

    // Always strip Content-Encoding in Chrome's response pipeline so fetch() yields raw wire bytes.
    // chrome.webRequest.onHeadersReceived still reports the true Content-Encoding & Content-Length.
    const dnrRespOps: DnrHeaderOp[] = [{ header: 'content-encoding', operation: 'remove' }];

    return helper.fetch({
      method,
      url: `${url.origin}${url.pathname}${url.search}`,
      headers: [...fetchHeaders],
      requestRules: dnrReqOps,
      responseRules: dnrRespOps,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      allowLocal,
    });
  }

  async #collectBody(iterable: AsyncIterable<Uint8Array<ArrayBuffer>>): Promise<Uint8Array<ArrayBuffer> | Blob> {
    let total = 0;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let blob: Blob | undefined;

    for await (const chunk of iterable) {
      total += chunk.length;
      if (total > this.#maxRequestBodyBytes) {
        throw new BadRequest(413, 'Request body exceeds Scry limit');
      }
      if (blob) {
        blob = new Blob([blob, chunk]);
      } else {
        chunks.push(chunk);
        if (total > SMALL_BODY_THRESHOLD) {
          blob = new Blob(chunks);
          chunks.length = 0;
        }
      }
    }
    if (blob) return blob;
    if (chunks.length === 1) return chunks[0]!;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }

  /**
   * Returns the whole answer, or a stream of it if it is too large to change anything in it.
   * Null means that nobody here can unpack it.
   */
  async #readAndDecompress(
    stream: ReadableStream<Uint8Array>,
    encoding: string,
  ): Promise<Uint8Array | ReadableStream<Uint8Array> | null> {
    let source = stream;
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      source = stream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
    } else if (encoding === 'deflate') {
      source = stream.pipeThrough(new DecompressionStream('deflate') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
    } else if (encoding && encoding !== 'identity') {
      await stream.cancel().catch(() => {});
      return null;
    }

    const reader = source.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        parts.push(value);
        total += value.length;
      }
      if (total > this.#maxIndexBytes) return continueWith(parts, reader);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  async #writeTextError(
    writer: WritableStreamDefaultWriter<Uint8Array>,
    request: RequestHead,
    status: number,
    reason: string,
    message: string,
    extraHeaders: Header[] | undefined,
    keepAlive: boolean,
  ): Promise<void> {
    const body = bytes(`${message}\n`);
    const headers: Header[] = [
      ['Content-Type', 'text/plain; charset=utf-8'],
      ...(extraHeaders ?? []),
    ];
    await writeResponse(writer, request, { status, reason, headers }, body, keepAlive);
  }
}

/** What was read already, and then the rest. */
function continueWith(parts: Uint8Array[], reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = parts.length > 0 ? { done: false, value: parts.shift() } : await reader.read();
      if (done) controller.close();
      else controller.enqueue(value!);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** What a web page can do: the browser follows redirects itself, and unpacks the answer. */
async function fetchOnPage({ method, url, headers, embeddedAuth, body, allowLocal }: UpstreamRequest): Promise<Upstream> {
  const allowed = new Headers(headers.filter(([name]) => PAGE_REQUEST_HEADERS.has(name.toLowerCase())));
  if (embeddedAuth && !allowed.has('authorization')) allowed.set('Authorization', embeddedAuth);
  const init: ScryFetchInit = { method, headers: allowed, credentials: 'omit', cache: 'no-store' };
  if (!allowLocal) init.targetAddressSpace = 'public';
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') init.body = body;
  return { response: await fetch(url, init).catch(() => undefined) };
}

/** The browser has unpacked the answer, so its length is not that of the header. */
function pageResponseHeaders(response: NonNullable<Upstream['response']>, method: string): Header[] {
  const headers = Array.from(response.headers.entries());
  if (method === 'HEAD') return headers;
  return headers.filter(([name]) => name !== 'content-length' && name !== 'content-encoding');
}

/** A page cannot see why a request failed. If this one works, the site has only refused to let us read. */
async function isReachable(url: URL): Promise<boolean> {
  const init: ScryFetchInit = { method: 'HEAD', mode: 'no-cors', credentials: 'omit', cache: 'no-store', targetAddressSpace: 'public' };
  return fetch(url, init).then(() => true, () => false);
}

function filterSupportedEncodings(value: string): string {
  const allowed = value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => {
      const name = p.split(';')[0]!.trim().toLowerCase();
      return name === 'gzip' || name === 'deflate' || name === 'identity';
    });
  return allowed.join(', ');
}

function parseStatusReason(statusLine: string | undefined): string | undefined {
  if (!statusLine) return undefined;
  const match = statusLine.match(/^HTTP\/\S+\s+\d{3}\s*(.*)$/);
  return match?.[1] || undefined;
}

function statusReason(status: number): string {
  switch (status) {
    case 200: return 'OK';
    case 204: return 'No Content';
    case 301: return 'Moved Permanently';
    case 302: return 'Found';
    case 303: return 'See Other';
    case 304: return 'Not Modified';
    case 307: return 'Temporary Redirect';
    case 308: return 'Permanent Redirect';
    case 400: return 'Bad Request';
    case 403: return 'Forbidden';
    case 404: return 'Not Found';
    case 413: return 'Payload Too Large';
    case 431: return 'Request Header Fields Too Large';
    case 501: return 'Not Implemented';
    case 502: return 'Bad Gateway';
    case 505: return 'HTTP Version Not Supported';
    default: return 'Status';
  }
}
