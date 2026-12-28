// Makes the requests of Scry, in the extension's service worker.
//
// Each request has a token at the end of its address, `#scry-TOKEN`, which Chrome never sends. By this token, a rule of
// declarativeNetRequest changes the headers that `fetch` does not let us change, and webRequest tells what `fetch` hides:
// the status line, all headers of the answer, and why a request failed. Nothing here logs what is in them.

import type { Header } from '../http.ts';
import type { DnrHeaderOp, ScryFetchInit, WebRequestMeta } from '../scry.ts';
import { DATA, QUESTIONS, WINDOW, type FromScry, type Progress, type Question, type Reminder, type ToScry } from './helper.ts';

interface Watched {
  ruleId: number;
  meta: WebRequestMeta;
  /** Chrome has told about it. */
  told: PromiseWithResolvers<void>;
}

const TOKEN = /#(scry-[\w-]+)$/;
const LAST_RULE = 4500;
/** What Chrome tells can come a little later than the answer. In milliseconds. */
const PATIENCE = 500;

const watched = new Map<string, Watched>();
let lastRule = 0;

const watchedAt = (url: string) => watched.get(TOKEN.exec(url)?.[1] ?? '');

// --- What Chrome tells ---------------------------------------------------------------

// Chrome's filters do not see the token.
const ALL_URLS: chrome.webRequest.RequestFilter = { urls: ['http://*/*', 'https://*/*'] };

/**
 * Only for as long as a request of Scry is on its way. Otherwise Chrome would start the service worker for every request
 * of every page that the user opens.
 */
function listen(): void {
  chrome.webRequest.onHeadersReceived.addListener(onHeadersReceived, ALL_URLS, ['responseHeaders', 'extraHeaders']);
  chrome.webRequest.onBeforeRedirect.addListener(onBeforeRedirect, ALL_URLS, ['responseHeaders', 'extraHeaders']);
  chrome.webRequest.onErrorOccurred.addListener(onErrorOccurred, ALL_URLS);
}

function stopListening(): void {
  chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceived);
  chrome.webRequest.onBeforeRedirect.removeListener(onBeforeRedirect);
  chrome.webRequest.onErrorOccurred.removeListener(onErrorOccurred);
}

const readHeaders = (headers: chrome.webRequest.HttpHeader[] = []): Header[] =>
  headers.flatMap(({ name, value, binaryValue }): Header[] => {
    if (value === undefined && !binaryValue) return [];
    return [[name, value ?? String.fromCharCode(...(binaryValue as unknown as number[]))]];
  });

function onHeadersReceived({ url, statusCode, statusLine, responseHeaders }: chrome.webRequest.OnHeadersReceivedDetails): undefined {
  const request = watchedAt(url);
  if (!request) return;
  Object.assign(request.meta, { statusCode, statusLine, responseHeaders: readHeaders(responseHeaders) });
  request.told.resolve();
}

function onBeforeRedirect({ url, statusCode, statusLine, responseHeaders, redirectUrl, ip }: chrome.webRequest.OnBeforeRedirectDetails): void {
  const request = watchedAt(url);
  if (!request) return;
  Object.assign(request.meta, { statusCode, statusLine, ip, redirectUrl: redirectUrl.replace(TOKEN, '') });
  if (responseHeaders) request.meta.responseHeaders = readHeaders(responseHeaders);
  request.told.resolve();
}

function onErrorOccurred({ url, error, ip }: chrome.webRequest.OnErrorOccurredDetails): void {
  const request = watchedAt(url);
  if (!request) return;
  // Chrome also calls it an error that nobody follows a redirect.
  if (request.meta.statusCode === undefined) request.meta.error = error;
  if (ip) request.meta.ip = ip;
  request.told.resolve();
}

// --- One request ---------------------------------------------------------------------

const toRules = (changes: DnrHeaderOp[]): chrome.declarativeNetRequest.ModifyHeaderInfo[] | undefined => {
  const { REMOVE, SET } = chrome.declarativeNetRequest.HeaderOperation;
  if (!changes.length) return undefined;
  return changes.map(({ header, operation, value = '' }) => (operation === 'remove' ? { header, operation: REMOVE } : { header, operation: SET, value }));
};

async function watch(token: string, { requestRules, responseRules }: Question): Promise<Watched> {
  const { updateSessionRules, RuleActionType, ResourceType } = chrome.declarativeNetRequest;
  const ruleId = (lastRule = (lastRule % LAST_RULE) + 1);
  const request: Watched = { ruleId, meta: {}, told: Promise.withResolvers() };
  if (!watched.size) listen();
  watched.set(token, request);
  await updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [{
      id: ruleId,
      priority: 1,
      action: { type: RuleActionType.MODIFY_HEADERS, requestHeaders: toRules(requestRules), responseHeaders: toRules(responseRules) },
      condition: {
        urlFilter: `#${token}|`,
        // Not for the pages that are open in the browser.
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: [ResourceType.XMLHTTPREQUEST],
      },
    }],
  });
  return request;
}

async function stopWatching(token: string): Promise<void> {
  const request = watched.get(token);
  watched.delete(token);
  if (!watched.size) stopListening();
  if (request) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [request.ruleId] }).catch(() => {});
}

async function fetchWatched(question: Question, body: BodyInit | undefined, signal: AbortSignal): Promise<{ response?: Response; meta: WebRequestMeta }> {
  const { method, url, headers, allowLocal } = question;
  const token = `scry-${crypto.randomUUID()}`;
  try {
    const { meta, told } = await watch(token, question);
    const init: ScryFetchInit = { method, headers, body, signal, credentials: 'omit', cache: 'no-store', redirect: 'manual' };
    if (!allowLocal) init.targetAddressSpace = 'public';
    const response = await fetch(`${url}#${token}`, init).catch(() => undefined);
    await Promise.race([told.promise, new Promise((resolve) => setTimeout(resolve, PATIENCE))]);
    return { response, meta };
  } finally {
    await stopWatching(token);
  }
}

// --- What Scry asks ------------------------------------------------------------------

/** How much Scry still takes. */
class Credit {
  #bytes = WINDOW;
  #wake = () => {};

  give(bytes: number): void {
    this.#bytes += bytes;
    this.#wake();
  }

  /** Waits until there is room for something. A larger piece may go too, or it would never. */
  async take(bytes: number): Promise<void> {
    while (this.#bytes <= 0) await new Promise<void>((resolve) => (this.#wake = resolve));
    this.#bytes -= bytes;
  }
}

/** Takes away what an earlier service worker has left, if Chrome has ended it in the middle of a request. */
async function cleanUp(): Promise<void> {
  // Chrome still has its listeners, and only forgets those that this one has added itself.
  listen();
  stopListening();
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map(({ id }) => id) });
}

/** Call this as soon as the service worker starts, or Chrome does not start it for the page that asks. */
export function helpScry(): void {
  const isClean = cleanUp().catch(() => {});
  const data = new BroadcastChannel(DATA);
  const running = new Map<string, (message: FromScry) => void>();
  data.onmessage = ({ data: message }: MessageEvent<FromScry>) => running.get(message.id)?.(message);

  async function answer(question: Question, report: (progress: Progress) => void): Promise<void> {
    const { id, method, lock, hasBody } = question;
    const tell = (message: ToScry) => data.postMessage(message);
    const stop = new AbortController();
    const body = Promise.withResolvers<BodyInit | undefined>();
    const credit = new Credit();
    const cancel = () => {
      stop.abort();
      body.resolve(undefined);
      credit.give(Infinity);
    };
    running.set(id, (message) => {
      if (message.op === 'body') body.resolve(message.body);
      else if (message.op === 'more') credit.give(message.bytes);
      else cancel();
    });
    // Scry's thread can end at any time, and nobody tells. Then this gets its lock.
    navigator.locks.request(lock, { mode: 'shared', signal: stop.signal }, cancel).catch(() => {});
    try {
      await isClean;
      if (hasBody) tell({ op: 'wantsBody', id });
      else body.resolve(undefined);
      const given = await body.promise;
      if (stop.signal.aborted) return;
      // Reading twice does no harm, but a site must not get an order twice.
      const isReading = method === 'GET' || method === 'HEAD';
      if (!isReading) report({ op: 'begun', id });
      const { response, meta } = await fetchWatched(question, given, stop.signal);
      report({ op: 'begun', id });
      tell({ op: 'head', id, meta, response: response && describe(response) });
      for await (const piece of response?.body ?? []) {
        await credit.take(piece.length);
        if (stop.signal.aborted) return;
        // A message takes all of the memory along, also what is around this piece.
        tell({ op: 'data', id, data: piece.length === piece.buffer.byteLength ? piece : piece.slice() });
      }
      tell({ op: 'end', id });
    } catch {
      if (!stop.signal.aborted) tell({ op: 'broken', id });
    } finally {
      running.delete(id);
      stop.abort();
      report({ op: 'done', id });
    }
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== QUESTIONS) return;
    /** The page can be gone. */
    const report = (progress: Progress) => {
      try {
        port.postMessage(progress);
      } catch {}
    };
    port.onMessage.addListener((message: Question | Reminder) => {
      if (message.op === 'fetch') void answer(message, report);
    });
  });
}

const describe = ({ type, status, statusText, headers, body }: Response) => ({ type, status, statusText, headers: [...headers], hasBody: body !== null });
