// What an app can do with the channel of its preview, which it can get hold of, and what it gets from the
// apps at other ports. preview/test has everything else.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { MessageChannel, type MessagePort as NodePort } from 'node:worker_threads';
import type { FromMachine, PreviewRequest, ToMachine } from '../src/preview-messages.ts';
import { Previews, type PublishedPorts } from '../src/previews.ts';
import { connectionOf } from '../src/way-out-node.ts';

test('a message that makes no sense harms nobody else', async (t) => {
  const previews = new Previews({ ports: () => [3000, 8080], connect: () => null });
  t.after(() => previews.close());
  const open = async (port: number): Promise<NodePort> => {
    const { port1, port2 } = new MessageChannel();
    previews.serve(port2 as unknown as MessagePort, { port, home: 'http://cauldron.localhost:2739' });
    assert.deepEqual(await once(port1, 'message'), [{ type: 'ports', ports: [3000, 8080] }]);
    return port1;
  };
  const other = await open(3000);
  const request = { type: 'request', id: 2, port: 8080, method: 'GET', target: '/', headers: [], body: null, languages: [], cookies: null };
  for (const message of [
    null,
    undefined,
    5,
    'text',
    [],
    { type: 'more', id: 1, bytes: 1n },
    { type: 'socket' },
    { type: 'socket', channel: {} },
    { ...request, headers: 5 },
    { ...request, target: null, languages: 'x' },
  ]) {
    const app = await open(8080);
    app.postMessage({ type: 'wait', id: 1, port: 8080 });
    // Either it hears that this does not work, or the channel is over.
    const reaction = Promise.race([once(app, 'close').then(() => 'closed'), once(app, 'message').then(([{ type }]) => type)]);
    app.postMessage(message);
    assert.match(await reaction, /^(closed|error)$/, `after ${typeof message === 'object' ? Object.keys(message ?? {}) : message}`);
    app.close();
  }
  const { port1: page, port2: channel } = new MessageChannel();
  other.postMessage({ ...request, type: 'socket', protocols: 1n, channel }, [channel]);
  assert.equal((await once(page, 'message'))[0].code, 1006);
  other.postMessage(request);
  const [answer] = await once(other, 'message');
  assert.deepEqual([answer.type, answer.reason], ['error', 'unpublished']);
  other.close();
});

// --- Apps at two ports -----------------------------------------------------------------

type Handler = (request: IncomingMessage, response: ServerResponse) => void;
type Received = Pick<IncomingMessage, 'method' | 'url' | 'headers'>;

/** Opens the preview at port 8080, with an app there and another one at port 3000. `more` are for other ports. */
async function openPreview(t: TestContext, handler: Handler, more: Record<number, Handler> = {}, refusal?: PublishedPorts['refusal']) {
  const received: Record<number, Received[]> = {};
  const real = new Map<number, number>();
  for (const [port, handle] of Object.entries({ 3000: handler, 8080: handler, ...more }).map(([port, handle]) => [Number(port), handle] as const)) {
    received[port] = [];
    const server = http.createServer((request, response) => {
      const { method, url, headers } = request;
      received[port]!.push({ method, url, headers });
      handle(request, response);
    });
    server.on('upgrade', ({ method, url, headers }, socket) => {
      received[port]!.push({ method, url, headers });
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    real.set(port, (server.address() as AddressInfo).port);
    t.after(() => (server.close(), server.closeAllConnections()));
  }
  const previews = new Previews({
    ports: () => [...real.keys()],
    connect: async (port) => {
      const socket = net.connect({ port: real.get(port)!, host: '127.0.0.1' });
      await once(socket, 'connect');
      return connectionOf(socket);
    },
    ...(refusal && { refusal }),
  });
  t.after(() => previews.close());
  const { port1, port2 } = new MessageChannel();
  const messages: FromMachine[] = [];
  let wake = () => {};
  (port1 as unknown as NodePort).on('message', (message: FromMachine) => (messages.push(message), wake()));
  previews.serve(port2 as unknown as MessagePort, { port: 8080, home: 'http://cauldron.localhost:2739' });
  const next = async () => {
    while (!messages.length) await new Promise<void>((resolve) => (wake = resolve));
    return messages.shift()!;
  };
  assert.equal((await next()).type, 'ports');
  let id = 0;
  /** Sends a request as the service worker does, and returns what the page would see. */
  const ask = async (address: string, more: Partial<PreviewRequest> = {}) => {
    const { port, pathname, search } = new URL(address);
    const request: PreviewRequest = {
      type: 'request',
      id: ++id,
      port: Number(port),
      method: 'GET',
      target: pathname + search,
      headers: [],
      body: null,
      client: 'page',
      mode: 'cors',
      destination: '',
      referrer: 'http://8080.cauldron.localhost:2739/',
      sender: null,
      isWanted: false,
      languages: ['en'],
      cookies: null,
      ...more,
    };
    port1.postMessage(request);
    const answer = await next();
    if (answer.type === 'blocked') return { blocked: answer.message };
    if (answer.type !== 'answer') throw new Error(JSON.stringify(answer));
    const pieces: Uint8Array[] = [];
    for (let part; answer.hasBody && (part = await next()).type === 'data'; ) pieces.push(part.data);
    if (!answer.hasBody) assert.equal((await next()).type, 'end');
    return { status: answer.status, headers: Object.fromEntries(answer.headers), text: Buffer.concat(pieces).toString('latin1') };
  };
  return { ask, received, previews, next, tell: (message: ToMachine, transfer: MessagePort[] = []) => port1.postMessage(message, transfer as unknown as NodePort[]) };
}

/** Why the page does not get an answer. Fails if it does. */
const reason = async (answer: Promise<object>) => {
  const { blocked } = (await answer) as { blocked?: string };
  assert.ok(blocked !== undefined, 'the page has got the answer');
  return blocked;
};

const SECRET = '{"secret":"of another app"}';
const ORIGIN = 'http://localhost:8080';

test('a page can only read an app at another port if that app allows it', async (t) => {
  let headers: Record<string, string> = {};
  const { ask, received } = await openPreview(t, (_, response) => response.writeHead(200, { 'content-type': 'application/json', ...headers }).end(SECRET));
  const cases: [name: string, headers: Record<string, string>, request: Partial<PreviewRequest>, expected: RegExp | null][] = [
    ['without permission', {}, {}, /^Access to fetch at 'http:\/\/localhost:3000\/notes\?all' from origin 'http:\/\/localhost:8080' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header is present on the requested resource\.$/],
    ['for everybody', { 'access-control-allow-origin': '*' }, {}, null],
    ['for everybody, with cookies', { 'access-control-allow-origin': '*', 'access-control-allow-credentials': 'true' }, { cookies: [] }, /must not be the wildcard '\*'/],
    ['for this page', { 'access-control-allow-origin': ORIGIN }, {}, null],
    ['for this page, with cookies', { 'access-control-allow-origin': ORIGIN }, { cookies: [] }, /'Access-Control-Allow-Credentials'/],
    ['for this page and its cookies', { 'access-control-allow-origin': ORIGIN, 'access-control-allow-credentials': 'true' }, { cookies: [] }, null],
    ['for another page', { 'access-control-allow-origin': 'http://localhost:5173' }, {}, /has a value 'http:\/\/localhost:5173' that is not equal to the supplied origin/],
    ['for something that is not an origin', { 'access-control-allow-origin': `${ORIGIN}/` }, {}, /that is not equal/],
    // Only an app that speaks to the machine itself can say these.
    ['when it says that it is a page', {}, { mode: 'navigate', destination: 'document' }, /No 'Access-Control-Allow-Origin'/],
    ['when it says that it is the same app', {}, { mode: 'same-origin', referrer: 'http://3000.cauldron.localhost:2739/' }, /No 'Access-Control-Allow-Origin'/],
    ['when it says that it is a script', {}, { mode: 'no-cors', destination: 'script' }, /the answer is not a picture/],
  ];
  for (const [name, given, request, expected] of cases) {
    headers = given;
    const answer = ask('http://localhost:3000/notes?all', request);
    if (expected) assert.match(await reason(answer), expected, name);
    else assert.equal((await answer as { text: string }).text, SECRET, name);
  }
  assert.ok(received[3000]!.every(({ method }) => method === 'GET'));
  headers = {};
  assert.equal((await ask('http://localhost:8080/notes') as { text: string }).text, SECRET, 'its own app');
});

test('a page only sees the headers that another app shows it', async (t) => {
  const { ask } = await openPreview(t, (request, response) => {
    const names = decodeURIComponent(request.url!.slice(2));
    response.writeHead(201, { 'access-control-allow-origin': '*', 'access-control-expose-headers': names, 'content-type': 'text/plain', location: '/notes/5', 'x-total': '7' }).end('made');
  });
  const seen = async (names: string, port = 3000) => Object.keys((await ask(`http://localhost:${port}/?${encodeURIComponent(names)}`) as { headers: object }).headers).filter((name) => /^(content-type|location|x-total)$/.test(name)).sort();
  assert.deepEqual(await seen(''), ['content-type']);
  assert.deepEqual(await seen('X-Total, Etag'), ['content-type', 'x-total']);
  assert.deepEqual(await seen('*'), ['content-type', 'location', 'x-total']);
  assert.deepEqual(await seen('', 8080), ['content-type', 'location', 'x-total']);
});

test('another app is asked before a request that no form can send', async (t) => {
  let permission: Record<string, string> = {};
  let status = 204;
  const { ask, received } = await openPreview(t, ({ method }, response) => {
    if (method === 'OPTIONS') response.writeHead(status, permission).end();
    else response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': ORIGIN, 'access-control-allow-credentials': 'true' }).end('done');
  });
  const app = received[3000]!;
  const json = { method: 'PUT', headers: [['Content-Type', 'application/json'], ['X-Own', '1']] as [string, string][], cookies: [['theme', 'dark', 'lax']] as PreviewRequest['cookies'] };

  assert.match(await reason(ask('http://localhost:3000/a', json)), /Response to preflight request doesn't pass access control check: No 'Access-Control-Allow-Origin'/);
  assert.deepEqual(app.map(({ method }) => method), ['OPTIONS'], 'the app has not got the request');
  const { headers } = app[0]!;
  assert.equal(headers.origin, ORIGIN);
  assert.equal(headers['access-control-request-method'], 'PUT');
  assert.equal(headers['access-control-request-headers'], 'content-type,x-own');
  assert.equal(headers.cookie, undefined);

  const allowed = { 'access-control-allow-origin': ORIGIN, 'access-control-allow-credentials': 'true' };
  permission = { ...allowed, 'access-control-allow-headers': 'Content-Type, X-Own' };
  assert.match(await reason(ask('http://localhost:3000/a', json)), /Method PUT is not allowed by Access-Control-Allow-Methods/);
  permission = { ...allowed, 'access-control-allow-headers': 'Content-Type', 'access-control-allow-methods': 'PUT, DELETE' };
  assert.match(await reason(ask('http://localhost:3000/a', json)), /Request header field x-own is not allowed by Access-Control-Allow-Headers/);
  permission = { ...allowed, 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
  assert.match(await reason(ask('http://localhost:3000/a', json)), /Method PUT is not allowed/, 'with cookies, * is a name like any other');
  permission = { ...allowed, 'access-control-allow-headers': 'content-type,x-own', 'access-control-allow-methods': 'PUT' };
  status = 404;
  assert.match(await reason(ask('http://localhost:3000/a', json)), /It does not have HTTP ok status/);
  assert.ok(app.every(({ method }) => method === 'OPTIONS'));

  status = 200;
  app.length = 0;
  assert.equal((await ask('http://localhost:3000/a', json) as { text: string }).text, 'done');
  assert.deepEqual(app.map(({ method }) => method), ['OPTIONS', 'PUT']);
  assert.equal(app[1]!.headers.cookie, 'theme=dark');
  assert.equal(app[1]!.headers['x-own'], '1');

  // The answer counts for 5 seconds, for what it allows, and at this address.
  app.length = 0;
  await ask('http://localhost:3000/a', json);
  await ask('http://localhost:3000/b', json);
  await reason(ask('http://localhost:3000/a', { ...json, headers: [['X-Other', '1']] }));
  assert.deepEqual(app.map(({ method, url }) => `${method} ${url}`), ['PUT /a', 'OPTIONS /b', 'PUT /b', 'OPTIONS /a']);

  // What forms can send goes right away, and so does everything for the page's own app.
  app.length = 0;
  await ask('http://localhost:3000/a', { method: 'POST', headers: [['Content-Type', 'text/plain;charset=UTF-8'], ['Accept', 'application/json, text/plain, */*'], ['User-Agent', 'Chrome (x)']] });
  await ask('http://localhost:8080/a', json);
  assert.deepEqual([...app, ...received[8080]!].map(({ method }) => method), ['POST', 'PUT']);
});

test('an app that says it only loads something cannot send more than a form', async (t) => {
  const { ask, received } = await openPreview(t, (_, response) => response.writeHead(204).end());
  await ask('http://localhost:3000/a', { mode: 'no-cors', method: 'POST', headers: [['Content-Type', 'application/json'], ['X-Own', '1'], ['Accept', '*/*']] });
  await reason(ask('http://localhost:3000/a', { mode: 'no-cors', method: 'DELETE' }));
  const [post, second] = received[3000]!;
  assert.deepEqual([post!.method, post!.headers['content-type'], post!.headers['x-own'], post!.headers.accept], ['POST', undefined, undefined, '*/*']);
  assert.equal(second!.method, 'OPTIONS');
});

test('an app that speaks to the machine itself finds no way around the question', async (t) => {
  const allows = (origin: string) => ({ 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'DELETE' });
  const { ask, received } = await openPreview(t, ({ url }, response) => response.writeHead(200, url === '/open' ? allows('*') : {}).end(), {
    300: (_, response) => response.writeHead(200, allows(ORIGIN)).end(),
  });
  const remove = { method: 'DELETE' };
  const methods = () => received[3000]!.splice(0).map(({ method }) => method);
  // Port and path together are the same text as for port 3000.
  await ask('http://localhost:300/', { ...remove, target: '0/notes' });
  assert.match(await reason(ask('http://localhost:3000/notes', remove)), /No 'Access-Control-Allow-Origin'/);
  assert.deepEqual(methods(), ['OPTIONS']);
  // Without cookies, everybody may. That says nothing about requests with cookies.
  await ask('http://localhost:3000/open', { ...remove, cookies: undefined });
  assert.deepEqual(methods(), ['OPTIONS', 'DELETE']);
  assert.match(await reason(ask('http://localhost:3000/open', { ...remove, cookies: [] })), /wildcard/);
  assert.deepEqual(methods(), ['OPTIONS']);
  // Some servers take a body that they do not expect for the next request.
  await ask('http://localhost:3000/open', { body: new Blob(['DELETE /notes HTTP/1.1\r\nHost: localhost\r\n\r\n']) });
  assert.equal(received[3000]![0]!.headers['content-length'], undefined);
});

test('a page can show and run files of other apps, but not read their pages and data', async (t) => {
  const picture = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const answers: Record<string, [headers: Record<string, string>, body: string | Buffer, status?: number]> = {
    '/style.css': [{ 'content-type': 'text/css; charset=utf-8' }, 'h1 {}'],
    '/app.js': [{ 'content-type': 'application/javascript' }, 'run()'],
    '/photo.webp': [{ 'content-type': 'image/webp', 'x-secret': 'yes' }, 'RIFF'],
    '/upload/1': [{ 'content-type': 'application/octet-stream' }, picture],
    '/upload/2': [{}, picture],
    '/moved': [{ location: '/photo.webp' }, '', 302],
    '/page': [{ 'content-type': 'text/html' }, '<h1>Private</h1>'],
    '/data': [{ 'content-type': 'application/json' }, SECRET],
    '/unknown': [{}, SECRET],
    '/notes.txt': [{ 'content-type': 'text/plain' }, 'BMW, GIF and other words'],
    '/own.png': [{ 'content-type': 'image/png', 'cross-origin-resource-policy': 'same-origin' }, picture],
    '/near.png': [{ 'content-type': 'image/png', 'cross-origin-resource-policy': 'same-site' }, picture],
  };
  const { ask } = await openPreview(t, ({ url, headers }, response) => {
    if (url === '/movie') {
      const start = Number(/\d+/.exec(headers.range ?? '')?.[0] ?? 0);
      const movie = Buffer.concat([Buffer.from('\0\0\0\x18ftypisom', 'latin1'), Buffer.alloc(100, 'x')]).subarray(start);
      return void response.writeHead(206, { 'content-range': `bytes ${start}-111/112`, 'content-type': 'binary/octet-stream' }).end(movie);
    }
    const [more, body, status = 200] = answers[url!]!;
    response.writeHead(status, more).end(body);
  });
  const load = (path: string, more: Partial<PreviewRequest> = {}) => ask(`http://localhost:3000${path}`, { mode: 'no-cors', destination: 'image', cookies: [], ...more });
  for (const path of ['/style.css', '/app.js', '/photo.webp', '/upload/1', '/upload/2', '/near.png']) {
    const { text, headers } = await load(path) as { text: string; headers: Record<string, string> };
    assert.equal(text, answers[path]![1].toString('latin1'), path);
    assert.equal(headers['x-secret'], undefined);
  }
  assert.equal((await load('/moved') as { headers: Record<string, string> }).headers.location, '/photo.webp');
  for (const path of ['/page', '/data', '/unknown', '/notes.txt', '/own.png']) await reason(load(path));

  // Later parts of a file do not show what it is.
  await reason(load('/movie', { headers: [['Range', 'bytes=50-']] }));
  await load('/movie', { headers: [['Range', 'bytes=0-']] });
  const { text, headers } = await load('/movie', { headers: [['Range', 'bytes=50-']] }) as { text: string; headers: Record<string, string> };
  assert.deepEqual([text.length, headers['content-range']], [62, 'bytes 50-111/112']);

  // `fetch` with `no-cors` gets an answer that says nothing.
  assert.deepEqual(await load('/data', { destination: '' }), { status: 200, headers: {}, text: '' });
});

test('an app cannot say that a request comes from another one', async (t) => {
  const { ask, received, tell } = await openPreview(t, (_, response) => response.writeHead(200, { 'access-control-allow-origin': '*' }).end());
  const headers: [string, string][] = [['Origin', 'http://localhost:3000'], ['Referer', 'http://localhost:3000/']];
  const lie = { referrer: 'http://3000.cauldron.localhost:2739/admin', headers };
  await ask('http://localhost:3000/a', { method: 'POST', ...lie });
  await ask('http://localhost:3000/a', { method: 'POST', mode: 'navigate', ...lie });
  const { port1: page, port2: channel } = new MessageChannel();
  tell({ type: 'socket', port: 3000, target: '/socket', protocols: [], languages: [], cookies: [], channel: channel as unknown as MessagePort, ...lie, headers: [...headers, ['X-Own', '1'], ['User-Agent', 'Chrome']] }, [channel as unknown as MessagePort]);
  assert.equal((await once(page as unknown as NodePort, 'message'))[0].code, 1006);
  assert.equal(received[3000]!.length, 3);
  assert.equal(received[3000]![2]!.headers['x-own'], undefined, 'a page cannot give headers to a WebSocket');
  for (const { headers } of received[3000]!) {
    assert.equal(headers.origin, ORIGIN);
    assert.equal(headers.referer, undefined);
    assert.notEqual(headers['sec-fetch-site'], 'same-origin');
  }
});

test('visits from other sites come without the cookies that do not want that', async (t) => {
  const { ask, received, tell } = await openPreview(t, (_, response) => {
    response.writeHead(200, { 'set-cookie': ['strict=1; HttpOnly; SameSite=Strict', 'lax=1; HttpOnly; SameSite=Lax', 'plain=1; HttpOnly', 'none=1; HttpOnly; Secure; SameSite=None'] }).end();
  });
  const cookies: PreviewRequest['cookies'] = [['seen-strict', '1', 'strict'], ['seen-lax', '1', 'lax'], ['seen-none', '1', 'none']];
  await ask('http://localhost:8080/', { cookies });
  const visit = async (more: Partial<PreviewRequest>) => {
    await ask('http://localhost:8080/', { mode: 'navigate', destination: 'document', referrer: '', cookies, ...more });
    const { cookie = '', origin, referer, 'sec-fetch-site': site } = received[8080]!.at(-1)!.headers;
    const names = cookie.split('; ').map((pair) => pair.split('=')[0]);
    const kinds = ['strict', 'lax', 'plain', 'none'].filter((name) => names.includes(name));
    assert.deepEqual(['strict', 'lax', 'none'].filter((name) => names.includes(`seen-${name}`)), kinds.filter((name) => name !== 'plain'), 'scripts can see the others');
    return `${site}: ${kinds.join(' ')}${origin ? `, origin ${origin}` : ''}${referer ? `, referer ${referer}` : ''}`;
  };
  const form = { method: 'POST', headers: [['Origin', 'null']] as [string, string][] };
  const evil = { referrer: 'https://evil.example/', headers: [['Origin', 'https://evil.example']] as [string, string][] };
  const all = 'strict lax plain none';

  assert.equal(await visit({}), `none: ${all}`, 'an address that somebody has typed');
  assert.equal(await visit({ sender: 'none' }), `none: ${all}`);
  assert.equal(await visit({ destination: 'iframe', sender: 'same-site' }), `none: ${all}`, "Cauldron's own view");
  assert.equal(await visit({ destination: 'iframe', referrer: 'http://webview-5.cauldron.localhost:2739/' }), `none: ${all}`, 'a view with a referrer');
  assert.equal(await visit({ sender: 'same-origin' }), `same-origin: ${all}`, 'a link in an app without referrers');
  assert.equal(await visit({ referrer: 'http://8080.cauldron.localhost:2739/a' }), `same-origin: ${all}, referer http://localhost:8080/a`);
  assert.equal(await visit({ referrer: 'http://3000.cauldron.localhost:2739/' }), `same-site: ${all}, referer http://localhost:3000/`);
  assert.equal(await visit({ referrer: evil.referrer }), 'cross-site: lax plain none, referer https://evil.example/');
  assert.equal(await visit({ sender: 'cross-site' }), 'cross-site: lax plain none', 'a link that hides where it is');
  assert.equal(await visit({ sender: 'cross-site', destination: 'iframe' }), 'cross-site: none', 'a frame of another site');
  assert.equal(await visit({ method: 'POST', ...evil }), 'cross-site: none, origin https://evil.example, referer https://evil.example/');
  assert.equal(await visit(form), 'cross-site: none, origin null', 'a form that hides where it is');

  // The pages of apps say when they send a form, before or after it is there.
  tell({ type: 'form' });
  assert.equal(await visit(form), `same-origin: ${all}, origin null`);
  assert.equal(await visit(form), 'cross-site: none, origin null', 'that was for one form');
  setTimeout(() => tell({ type: 'form' }), 100);
  assert.equal(await visit(form), `same-origin: ${all}, origin null`);
});

// --- Pages of several projects ----------------------------------------------------------

test('a page reaches the ports that its container does, whatever it says about itself', async (t) => {
  const asked: string[] = [];
  let may = false;
  const { ask, received, tell } = await openPreview(t, (_, response) => response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end('hello'), {}, async (from, port) => {
    asked.push(`${JSON.stringify(from)} ${port}`);
    return may ? null : { message: 'It belongs to blog.', advice: 'Ask somebody.' };
  });
  const [own, other] = ['http://localhost:8080/', 'http://localhost:3000/'];
  for (const more of [{}, { mode: 'no-cors', destination: 'image' }, { mode: 'navigate', destination: 'document', isWanted: true, referrer: 'http://cauldron.localhost:2739/' }]) {
    assert.equal(await reason(ask(other, more)), 'It belongs to blog. Ask somebody.');
  }
  const { port1: page, port2: channel } = new MessageChannel();
  tell({ type: 'socket', port: 3000, target: '/', protocols: [], headers: [], referrer: '', languages: [], cookies: null, channel: channel as unknown as MessagePort }, [channel as unknown as MessagePort]);
  assert.equal((await once(page, 'message'))[0].code, 1006);
  page.close();
  assert.deepEqual(new Set(asked), new Set(['{"port":8080,"home":"http://cauldron.localhost:2739"} 3000']));
  assert.deepEqual(received[3000], []);
  may = true;
  assert.equal(((await ask(other)) as { text: string }).text, 'hello');

  // Who has sent the user to this page.
  may = false;
  const visit = async (referrer: string, more: Partial<PreviewRequest> = {}) => {
    asked.length = 0;
    const answer = await ask(own, { mode: 'navigate', destination: 'document', referrer, ...more }).then(() => 'open', (error: Error) => JSON.parse(error.message));
    return [answer === 'open' ? answer : `${answer.type} ${answer.isWanted}`, asked.join()];
  };
  const view = (label: string) => `http://webview-${label}.cauldron.localhost:2739/`;
  const [frame, wanted] = [{ destination: 'iframe' }, { isWanted: true }];
  for (const [referrer, more, expected] of [
    ['http://cauldron.localhost:2739/', frame, ['open', '']],
    [view('v'.repeat(52)), frame, ['open', '']],
    [view(`${'v'.repeat(39)}0123456789ab`), frame, ['refused false', '{"view":"0123456789ab"} 8080']],
    // Nobody makes such an address.
    [view('abc'), frame, ['refused false', 'null 8080']],
    ['http://other.cauldron.localhost:2739/', frame, ['refused false', 'null 8080']],
    ['http://8080.cauldron.localhost:2739/', frame, ['open', '']],
    ['http://3000.cauldron.localhost:2739/', {}, ['refused false', '{"port":3000} 8080']],
    ['http://3000.cauldron.localhost:2739/', wanted, ['open', '']],
    ['http://3000.cauldron.localhost:2739/', { ...frame, ...wanted }, ['refused true', '{"port":3000} 8080']],
    ['http://3000.cauldron.localhost:2739/', { ...wanted, method: 'POST' }, ['refused false', '{"port":3000} 8080']],
    ['https://example.com/', { method: 'POST' }, ['open', '']],
    ['https://example.com/', frame, ['refused false', 'null 8080']],
    ['', { sender: 'none' }, ['open', '']],
    ['', { sender: 'same-site' }, ['refused false', 'null 8080']],
    ['', { sender: 'same-site', ...frame, ...wanted }, ['refused true', 'null 8080']],
    ['', { sender: 'cross-site', ...wanted }, ['open', '']],
    ['', {}, ['refused false', 'null 8080']],
  ] as const) {
    assert.deepEqual(await visit(referrer, more), expected, `${referrer} ${JSON.stringify(more)}`);
  }
});

test('a page only waits for its own port', async (t) => {
  const { tell, next } = await openPreview(t, (_, response) => response.end());
  for (const [id, port] of [[1, 3000], [2, 8080]] as const) {
    tell({ type: 'wait', id, port });
    assert.deepEqual(await next(), { type: 'ready', id, isReady: port === 8080 });
  }
});
