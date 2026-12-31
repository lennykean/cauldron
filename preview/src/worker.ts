/// <reference lib="webworker" />
// The service worker of app previews. The browser asks it for everything that a preview loads, and
// it gets the answers from the machine. It only passes on: machine/src/previews.ts decides.
//
// The browser stops it whenever nothing has happened for a while, and starts it again for the next
// request. So everything here has to work from an empty state.
//
// This file is served on its own, without its types. It can only import types.

import type { FromMachine, FromPage, PreviewAnswer, PreviewProblem, PreviewRequest, Sender, ToMachine, ToSocket } from '../../machine/src/preview-messages.ts';
import type { ToFrame, ToPage, ToWorker } from './messages.ts';

declare const self: ServiceWorkerGlobalScope & { cookieStore: CookieStore };

/** Everything under this is ours, and never reaches the app. */
const OWN = '/.cauldron/';
/** The published port that this preview shows: `http://8080.cauldron.localhost:2739` is 8080. */
const [, ownLabel] = /\/\/(\d+)\./.exec(location.origin) ?? [];
const OWN_PORT = Number(ownLabel);
/** The other previews are next to this one. */
const HOME = location.host.replace(/^\d+\./, '');
/** How long a page with a machine can take to answer. It has to start its worker first. */
const PATIENCE = 5000;

self.addEventListener('install', () => void self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(Promise.all([self.clients.claim(), self.registration.navigationPreload.enable()])));

// --- The way to the machine ----------------------------------------------------------

/** A channel to the machine, through the hidden frame in the page that has it. */
interface Link {
  ports: number[];
  frame: WindowClient;
  /** The frame holds this lock for as long as it is there. */
  lock: string;
  isGone: boolean;
  post(message: ToMachine, transfer?: Transferable[]): void;
  /** Sends a message with a number, and returns the answers one by one. */
  ask(message: DistributiveOmit<Extract<ToMachine, { id: number }>, 'id'>): Exchange;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Answer = Extract<FromMachine, { id: number }>;

interface Exchange {
  id: number;
  next(): Promise<Answer>;
  /** Nothing more is wanted. */
  end(): void;
}

let link: Promise<Link | null> | null = null;
let count = 0;

/** Null if no page with a machine is open. */
async function reach(): Promise<Link | null> {
  const current = (link ??= connect());
  const found = await current;
  if (found && !found.isGone) return found;
  if (link === current) link = null;
  // The page was closed or loaded again. There may be a new one.
  return found ? reach() : null;
}

async function connect(): Promise<Link | null> {
  const windows = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  const frames = windows.filter(({ url }) => new URL(url).pathname === `${OWN}frame`);
  if (!frames.length) return null;
  const found = Promise.withResolvers<Link | null>();
  setTimeout(() => found.resolve(null), PATIENCE);
  for (const frame of frames) {
    const { port1, port2 } = new MessageChannel();
    openLink(port1, frame).then(found.resolve);
    const message: ToFrame = { type: 'connect', lock: lockOf(frame) };
    frame.postMessage(message, [port2]);
  }
  return found.promise;
}

const lockOf = ({ id }: Client) => `cauldron-machine-${id}`;

/** Resolves when the machine has said something. */
function openLink(channel: MessagePort, frame: WindowClient): Promise<Link> {
  const exchanges = new Map<number, (answer: Answer) => void>();
  const opened = Promise.withResolvers<Link>();
  const result: Link = {
    ports: [],
    frame,
    lock: lockOf(frame),
    isGone: false,
    post: (message, transfer = []) => channel.postMessage(message, transfer),
    ask(message) {
      const id = ++count;
      const answers: Answer[] = [];
      let wake = () => {};
      exchanges.set(id, (answer) => {
        answers.push(answer);
        wake();
      });
      channel.postMessage({ ...message, id });
      return {
        id,
        async next() {
          while (!answers.length) await new Promise<void>((resolve) => (wake = resolve));
          return answers.shift()!;
        },
        end: () => void exchanges.delete(id),
      };
    },
  };
  channel.onmessage = ({ data }: MessageEvent<FromMachine>) => {
    if (data.type !== 'ports') return exchanges.get(data.id)?.(data);
    result.ports = data.ports;
    opened.resolve(result);
    void tellPages({ type: 'ports', ports: data.ports });
  };
  // A channel does not tell when its other end is gone. But whoever waits for a lock gets it when
  // the page that holds it was closed, loaded again, or has crashed.
  void opened.promise.then(() => self.navigator.locks.request(result.lock, () => {
    result.isGone = true;
    for (const [id, receive] of exchanges) receive({ type: 'error', id, reason: 'broken', message: 'The machine is gone' });
  }));
  return opened.promise;
}

async function tellPages(message: ToPage): Promise<void> {
  for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage(message);
}

// --- Requests ------------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const isOwn = url.origin === location.origin && url.pathname.startsWith(OWN);
  // An answer can be there first, and then the browser would complain in the console of the app.
  if (event.request.mode === 'navigate') event.waitUntil(event.preloadResponse.catch(() => {}));
  // Only pages of this port can ask for it: the requests of others go to their own worker. But every page can lead a frame there.
  const isWaiting = url.pathname === `${OWN}wait` && event.request.mode !== 'navigate' && event.clientId !== '';
  if (isOwn && !isWaiting) return; // The server has these.
  if (isOwn) return event.respondWith(wait(event));
  const port = portOf(url);
  if (port !== null) event.respondWith(answer(event, url, port));
});

/** The published port that an address would lead to, or null if it is somewhere else for sure. */
function portOf({ protocol, hostname, host, port }: URL): number | null {
  if (protocol !== location.protocol && protocol !== 'http:') return null;
  if (host === location.host) return OWN_PORT;
  if (host.endsWith(`.${HOME}`)) return Number(/^\d+(?=\.)/.exec(host)?.[0]) || null;
  return protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname) ? Number(port || 80) : null;
}

async function answer(event: FetchEvent, url: URL, port: number): Promise<Response> {
  const { request, clientId } = event;
  const isPage = request.mode === 'navigate';
  const visit = isPage ? await visitOf(event) : { referrer: referrerOf(request), sender: null, isWanted: false };
  const machine = await reach();
  // In a frame, it is Cauldron that shows the app, and only its machine is not there yet.
  const closed = request.destination === 'iframe' ? 'early' : 'closed';
  if (!machine) return isPage ? showProblem(closed, port, visit) : Response.error();
  // Something else on this PC. The browser can reach it itself.
  if (!url.host.endsWith(HOME) && !machine.ports.includes(port)) return fetch(request);
  const { method, mode, destination, credentials } = request;
  const mayHaveCookies = credentials === 'include' || (credentials === 'same-origin' && port === OWN_PORT);
  const exchange = machine.ask({
    type: 'request',
    port,
    method,
    target: url.pathname + url.search,
    headers: [...request.headers],
    body: method === 'GET' || method === 'HEAD' ? null : await request.blob(),
    client: clientId,
    mode,
    destination,
    ...visit,
    languages: navigator.languages,
    cookies: mayHaveCookies ? await readCookies(url) : null,
  });
  const cancel = () => {
    machine.post({ type: 'cancel', id: exchange.id });
    exchange.end();
  };
  request.signal.addEventListener('abort', cancel);
  const first = await exchange.next();
  if (first.type !== 'answer') {
    exchange.end();
    if (first.type === 'blocked') void explain(clientId, first.message);
    if (first.type === 'refused') return showRefusal(first, port, request);
    const isShown = isPage && first.type === 'error';
    return isShown ? showProblem(machine.isGone ? closed : first.reason, port, visit, method) : Response.error();
  }
  if (first.cookies.length) await writeCookies(machine, first.cookies);
  if (!first.hasBody) exchange.end();
  const isEvents = request.headers.get('accept') === 'text/event-stream';
  return makeResponse(first, first.hasBody ? readBody(machine, exchange, cancel, isEvents) : null);
}

const referrerOf = ({ referrer }: Request) => (referrer === 'about:client' ? '' : referrer);

/** Who has sent the user to a page. */
type Visit = Pick<PreviewRequest, 'referrer' | 'sender' | 'isWanted'>;

/** For pages that have waited for the app and now load themselves again, by client. The browser says that they are the sender. */
const comingBack = new Map<string, Visit>();

/**
 * Without a referrer, the browser only tells it to servers. Ours answers with it when the browser asks ahead of us, which it
 * does not do for forms.
 */
async function visitOf({ request, clientId, preloadResponse }: FetchEvent): Promise<Visit> {
  const before = comingBack.get(clientId);
  comingBack.delete(clientId);
  if (before) return before;
  const referrer = referrerOf(request);
  // Our server can be gone. If it refuses, the address may be too long for it, and that can be somebody's intention.
  const preload: Response | undefined = await preloadResponse.catch(() => undefined);
  // No other website can load a page again. TypeScript does not know these properties yet.
  const { isReloadNavigation, isHistoryNavigation } = request as Request & { isReloadNavigation?: boolean; isHistoryNavigation?: boolean };
  const isWanted = !!isReloadNavigation || !!isHistoryNavigation || preload?.headers.get('Cauldron-Click') === '?1';
  if (referrer) return { referrer, sender: null, isWanted };
  if (preload) return { referrer, sender: readSender(preload), isWanted };
  return { referrer, sender: isReloadNavigation ? 'same-origin' : null, isWanted };
}

/** A browser that does not say it could be asking for anybody. */
const toSender = (sender: string) => (sender === 'unknown' ? null : (sender as Sender));
const readSender = ({ headers }: Response) => toSender(headers.get('Cauldron-Sender') ?? 'cross-site');

/** Writes into the console of the page. That of a service worker is another one, where nobody looks. */
async function explain(clientId: string, message: string): Promise<void> {
  const client = await self.clients.get(clientId);
  if (client?.type === 'window') client.postMessage({ type: 'blocked', message } satisfies ToPage);
  // A worker does not hear it.
  else await tellPages({ type: 'blocked', message });
}

function makeResponse({ status, statusText, headers }: PreviewAnswer, body: ReadableStream | null): Response {
  try {
    return new Response(body, { status, statusText, headers });
  } catch {
    return Response.error(); // Such as status 999.
  }
}

function readBody(machine: Link, exchange: Exchange, cancel: () => void, isEvents: boolean): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await exchange.next();
      if (next.type === 'data') {
        controller.enqueue(next.data);
        return machine.post({ type: 'more', id: exchange.id, bytes: next.data.length });
      }
      exchange.end();
      // After a normal end, an EventSource connects again. After an error from here, it does not,
      // although it does when a real connection breaks.
      if (next.type === 'end' || isEvents) controller.close();
      else controller.error(new TypeError('The app has stopped in the middle of its answer'));
    },
    cancel,
  }, { highWaterMark: 0 });
}

// --- Cookies -------------------------------------------------------------------------

/** Those that scripts can see. The machine has the others. */
async function readCookies(url: URL): Promise<NonNullable<FromPage['cookies']>> {
  const found: (CookieListItem & Partial<CookieInit>)[] = await self.cookieStore.getAll({ url: new URL(url.pathname, location.origin).href });
  return found.map(({ name, value, sameSite }) => [name ?? '', value ?? '', sameSite ?? 'lax']);
}

/**
 * Lets the hidden frame set them. `cookieStore.set` could do it here, but it changes a path of `/a`
 * to `/a/`. If a script of the app then sets the same cookie, there would be two.
 */
async function writeCookies({ frame }: Link, cookies: string[]): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  const message: ToFrame = { type: 'cookies', cookies };
  const isDone = new Promise((resolve) => (port1.onmessage = resolve));
  frame.postMessage(message, [port2]);
  await Promise.race([isDone, new Promise((resolve) => setTimeout(resolve, PATIENCE))]);
  port1.close();
}

// --- WebSockets ----------------------------------------------------------------------

self.addEventListener('message', (event) => event.waitUntil(receive(event)));

async function receive({ data, ports: [channel], source }: ExtendableMessageEvent): Promise<void> {
  const message = data as ToWorker;
  if (message?.type === 'form') return (await reach())?.post({ type: 'form' });
  if (message?.type === 'visit' && channel) {
    const { referrer, sender, click } = message;
    comingBack.set((source as Client).id, { referrer, sender: referrer ? null : toSender(sender), isWanted: click === '?1' });
    return channel.postMessage('heard');
  }
  if (message?.type !== 'socket' || !channel) return;
  const machine = await reach();
  const url = new URL(message.address);
  const post = (first: ToSocket) => channel.postMessage(first);
  if (!machine) return post({ type: 'close', code: 1006, reason: '', isClean: false });
  post({ type: 'lock', name: machine.lock });
  // The browser can stop this worker at any time, so it cannot wait for the end of the page itself.
  const watch = message.lock ? new MessageChannel() : undefined;
  if (watch) machine.frame.postMessage({ type: 'watch', lock: message.lock } satisfies ToFrame, [watch.port1]);
  machine.post({
    type: 'socket',
    port: message.port,
    target: url.pathname + url.search,
    protocols: message.protocols,
    headers: [['User-Agent', navigator.userAgent]],
    referrer: (source as Client | null)?.url ?? '',
    languages: navigator.languages,
    cookies: await readCookies(url),
    channel,
    gone: watch?.port2,
  }, watch ? [channel, watch.port2] : [channel]);
}

// --- What the browser shows when there is no answer ----------------------------------

/** Pages without an app ask here whether it is worth to load them again. They say who had sent the user to them. */
async function wait({ request, clientId }: FetchEvent): Promise<Response> {
  const machine = await reach();
  if (!machine) return new Response(null, { status: 503 });
  const exchange = machine.ask({ type: 'wait', port: OWN_PORT });
  const answer = await exchange.next();
  exchange.end();
  if (answer.type !== 'ready' || !answer.isReady) return new Response(null, { status: 503 });
  const visit = new URL(request.url).searchParams;
  comingBack.set(clientId, { referrer: visit.get('referrer') ?? '', sender: (visit.get('sender') || null) as Sender | null, isWanted: visit.has('wanted') });
  return new Response(null, { status: 204 });
}

type Problem = PreviewProblem | 'closed' | 'early';

const PROBLEMS: Record<Problem, (address: string) => [title: string, text: string, canWait: boolean]> = {
  closed: (address) => [
    'Cauldron is not open',
    `${address} runs in Cauldron, and only while its page is open in this browser. This page continues on its own.`,
    true,
  ],
  early: (address) => ['Cauldron is starting', `${address} runs in Cauldron. This page continues as soon as that is ready.`, true],
  unpublished: (address) => ['Nothing is here yet', `No container has published ${address}. This page continues when one does.`, true],
  refused: (address) => ['The app is starting', `Nothing answers at ${address} yet. This page continues when something does.`, true],
  broken: (address) => ['The app did not answer', `Something at ${address} has closed the connection without an answer. The logs of the container may say why.`, false],
  notHttp: (address) => ['This is not a web page', `Something answers at ${address}, but not in HTTP. It may be a database, or a server that wants HTTPS.`, false],
};

/** After a while, "it is starting" may not be true any more: nobody has to start what was here. In milliseconds. */
const STARTING = 10_000;
const isStarting = (problem: Problem) => problem === 'early' || problem === 'refused';

const nameOf = (port: number) => (port === 80 ? 'localhost' : `localhost:${port}`);

function showProblem(problem: Problem, port: number, { referrer, sender, isWanted }: Visit, method = 'GET'): Response {
  const [title, text, canWait] = PROBLEMS[problem](nameOf(port));
  // Loading a page again would send the form a second time.
  const isWaiting = canWait && method === 'GET';
  const home = `${location.protocol}//${HOME}/`;
  const more = problem === 'closed' ? `<a href="${home}" target="_blank" rel="noopener">Open Cauldron</a>` : isWaiting ? '' : '<a href="">Try again</a>';
  const visit = new URLSearchParams({ referrer, sender: sender ?? '', ...(isWanted && { wanted: '' }) });
  return showPage({ title, text, isWaiting, status: canWait ? 503 : 502, more, script: isWaiting ? `${isStarting(problem) ? `
  setTimeout(() => {
    document.title = document.querySelector('h1').textContent = 'Nothing answers at ${nameOf(port)}';
    document.querySelector('p').textContent = 'It may take longer to start, or it has stopped. This page continues as soon as something answers.';
    document.querySelector('.waits').classList.remove('waits');
  }, ${STARTING});` : ''}
  (async () => {
    for (;;) {
      const answer = await fetch('${OWN}wait?${visit}').catch(() => null);
      if (answer?.ok) return location.reload();
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  })();` : '' });
}

/**
 * Another project has led here. The page says why it is not there. The browser tells it what is around it, and no other
 * page can change that: if it is only Cauldron, somebody has clicked a link in the app that Cauldron shows, and goes on.
 * In a tab, they can go on with a click. Then this page has sent them, and the app is there.
 */
function showRefusal({ message, advice, isWanted }: Extract<FromMachine, { type: 'refused' }>, port: number, { method, destination }: Request): Response {
  const canGoOn = method === 'GET';
  const isTab = destination === 'document';
  const itself = new URLSearchParams({ referrer: `${location.origin}/` });
  return showPage({
    title: `${nameOf(port)} belongs to another environment`,
    text: `${escape(message)} ${escape(advice)}`,
    isWaiting: false,
    status: 403,
    more: isTab && canGoOn ? '<a href="" onclick="location.reload(); return false">Open it this time</a>' : '',
    script: !isTab && canGoOn && isWanted ? `
  (async () => {
    const isCauldron = ({ host }) => host === '${HOME}' || (host.endsWith('.${HOME}') && /^webview-[0-9a-v]{52}[.]/.test(host));
    if (![...location.ancestorOrigins].every((origin) => isCauldron(new URL(origin)))) return;
    const answer = await fetch('${OWN}wait?${itself}');
    if (answer.ok) location.reload();
  })();` : '',
  });
}

const escape = (text: string) => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

interface OwnPage {
  title: string;
  text: string;
  isWaiting: boolean;
  status: number;
  /** HTML below the text. */
  more: string;
  script: string;
}

function showPage({ title, text, isWaiting, status, more, script }: OwnPage): Response {
  const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title}</title>
<!-- Or the browser asks the app for one, and this page may be there because nobody should. -->
<link rel="icon" href="data:,">
<script src="${OWN}page.js"></script>
<style>
  :root { color-scheme: light dark; --text: light-dark(#2b2724, #d9d4cf); --soft: light-dark(#6d6660, #9b948d); --brew: light-dark(#c8641b, #e8893a) }
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; justify-items: center; text-align: center;
    background: light-dark(#fbfaf8, #1d1b19); color: var(--soft); font: 14px/1.5 system-ui, sans-serif }
  h1 { margin: 14px 0 4px; color: var(--text); font-size: 18px; font-weight: 600 }
  p { margin: 0 24px 14px; max-width: 42ch; text-wrap: balance }
  a { color: var(--brew) }
  svg { color: var(--text) }
  .waits { animation: shift 2.4s ease-in-out infinite }
  @keyframes shift { 0%, 40%, 100% { transform: none } 20% { transform: translateY(2px) } 70% { transform: rotate(-3deg) } }
  @media (prefers-reduced-motion: reduce) { .waits { animation: none } }
</style>
<svg width="72" height="72" viewBox="0 0 32 32" aria-hidden="true">
  <g${isWaiting ? ' class="waits" style="transform-origin: 16px 27px"' : ''}>
    <path fill="currentColor" d="M4.4 5.7C4.4 4.2 9.6 3 16 3S27.6 4.2 27.6 5.7C27.6 6.7 26.4 7.5 24.5 7.9 26.9 9.7 28.2 11.9 28.2 14 28.2 18.4 22.8 21 16 21S3.8 18.4 3.8 14C3.8 11.9 5.1 9.7 7.5 7.9 5.6 7.5 4.4 6.7 4.4 5.7Z"/>
    <ellipse cx="16" cy="5.7" rx="8.7" ry="1.4" style="fill: var(--brew)"/>
  </g>
  <path fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" d="M11.7 20 9.5 23.7 11.3 27.7M8.4 28.9 11.3 27.7 14.9 29M11.3 27.7 12 29.7M20.3 20 18.5 24 20.7 27.7M17.8 28.9 20.7 27.7 24.3 29M20.7 27.7 21.4 29.7"/>
</svg>
<h1>${title}</h1>
<p>${text}</p>
${more}
${script && `<script>${script}
</script>`}`;
  return new Response(page, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // The page with the machine can only show frames that agree to this.
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}
