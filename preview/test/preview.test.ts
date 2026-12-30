// Previews in Chrome: real pages, the real service worker and the real server. Only the network
// between the machine and the apps is a stand-in. See rig.ts.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net, { type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Frame, Page } from 'puppeteer-core';
import { mainApp, otherApp, startApp, website, type App } from './apps.ts';
import { show, startRig, waitForFrame, type Rig } from './rig.ts';

let rig: Rig;
let app: App;
let other: App;
let home: Page;

before(async () => {
  rig = await startRig();
  app = await startApp(mainApp);
  other = await startApp(otherApp);
  home = await rig.openHome({ 8080: app.port, 3000: other.port });
}, { timeout: 60_000 });

after(async () => {
  await rig?.close();
  app?.close();
  other?.close();
});

/** Opens an address in a tab of its own, and closes it after `use`. */
async function inTab<T>(address: string, use: (page: Page) => Promise<T>): Promise<T> {
  const page = await rig.browser.newPage();
  try {
    await page.goto(address);
    return await use(page);
  } finally {
    await page.close();
  }
}

/** The page that finally shows up, after the one that installs the service worker. This also works in a tab in the background. */
async function waitForText(page: Page, text: string): Promise<void> {
  let shown = 'nothing';
  for (const end = performance.now() + 15_000; performance.now() < end; await sleep(100)) {
    // While another page loads, there is none to ask.
    shown = await page.evaluate(() => document.body?.textContent ?? '').catch(() => shown);
    if (shown.includes(text)) return;
  }
  throw new Error(`"${text}" is not there after 15 s, but: ${shown.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
}

const get = (page: Page, target: string, options: RequestInit = {}): Promise<any> =>
  page.evaluate(async (target, options) => (await fetch(target, options)).json(), target, options);

test('shows an app in a frame of a page with shared memory', async () => {
  assert.equal(await home.evaluate(() => window.page.isIsolated), true);
  const frame = await show(home, 'http://localhost:8080/');
  assert.equal(await frame.$eval('h1', (h1) => h1.textContent), 'Hello from a container');
  assert.equal(await frame.$eval('h1', (h1) => getComputedStyle(h1).color), 'rgb(1, 2, 3)');
  // The script of the app ran after ours, and finds nothing of ours.
  assert.deepEqual(await frame.evaluate(() => (window as any).app), { worker: false, socket: 'WebSocket', ours: 0 });
  assert.equal(await frame.evaluate(() => document.compatMode), 'CSS1Compat');
});

test('shows an app in a tab of its own', async () => {
  await inTab(rig.at(8080, '/second?x=1'), async (page) => {
    await waitForText(page, 'Second');
    assert.equal(page.url(), rig.at(8080, '/second?x=1'));
    assert.equal(await page.evaluate(() => sessionStorage.length), 0);
  });
});

test('an app cannot reach the page with the machine', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  const reached = await frame.evaluate(() => {
    try {
      return String(window.parent.document);
    } catch (error) {
      return (error as Error).name;
    }
  });
  assert.equal(reached, 'SecurityError');
  // It could read what is on the server, but there is nothing secret. Only the page may use the registries.
  const other = await frame.evaluate((home) => fetch(`${home}/registry/docker.io/v2/`).then(() => 'reached', () => 'refused'), rig.home);
  assert.equal(other, 'refused');
});

test('the app gets the request that a browser at localhost sends', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    app.requests.length = 0;
    const plain = await get(page, '/request');
    assert.equal(plain.headers.host, 'localhost:8080');
    assert.equal(plain.headers.referer, 'http://localhost:8080/');
    assert.equal(plain.headers.origin, undefined);
    assert.equal(plain.headers['sec-fetch-site'], 'same-origin');
    assert.equal(plain.headers['sec-fetch-mode'], 'cors');
    assert.equal(plain.headers['sec-fetch-dest'], 'empty');
    assert.match(plain.headers['user-agent'], /Chrome\/\d+/);
    assert.match(plain.headers['accept-language'], /^en-US/);
    assert.equal(plain.headers.accept, '*/*');
    const post = await get(page, '/request', { method: 'POST', body: JSON.stringify({ a: 1 }), headers: { 'Content-Type': 'application/json', 'X-Own': 'yes' } });
    assert.equal(post.headers.origin, 'http://localhost:8080');
    assert.equal(post.headers['content-type'], 'application/json');
    assert.equal(post.headers['content-length'], '7');
    assert.equal(post.headers['x-own'], 'yes');
    await page.goto(rig.at(8080, '/second'));
    const visit = app.requests.find(({ url }) => url === '/second')!;
    assert.equal(visit.headers['sec-fetch-mode'], 'navigate');
    assert.equal(visit.headers['sec-fetch-dest'], 'document');
    assert.match(visit.headers.accept!, /^text\/html/);
    assert.equal(visit.headers['upgrade-insecure-requests'], '1');
  });
});

test('logs in with a form, a redirect to localhost, and a cookie that scripts cannot see', async () => {
  await home.evaluate(() => void window.page.view.open('http://localhost:8080/account'));
  const frame = await waitForFrame(home, 'http://localhost:8080/login');
  await frame.click('button');
  const account = await waitForFrame(home, 'http://localhost:8080/account');
  await account.waitForSelector('#user');
  assert.equal(await account.$eval('#user', (user) => user.textContent), 'baba');
  assert.equal(await account.evaluate(() => document.cookie), 'theme=dark');
  // The same browser is logged in in its other tabs, and at other ports, as at a real localhost.
  await inTab(rig.at(8080, '/account'), async (page) => {
    await waitForText(page, 'baba');
    assert.deepEqual(await get(page, '/cookies'), { session: 'baba', theme: 'dark' });
    assert.deepEqual(await get(page, '/cookies', { credentials: 'omit' }), {});
    const api = await get(page, 'http://localhost:3000/api', { credentials: 'include' });
    assert.equal(api.cookies.session, 'baba');
    await page.goto(rig.at(8080, '/logout'));
    assert.deepEqual(await get(page, '/cookies'), { theme: 'dark' });
  });
});

test('scripts and the app change the same cookies', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    // Apps send UTF-8. Node would make one byte of each character.
    const setBy = (...cookies: string[]) => {
      const bytes = cookies.map((cookie) => Buffer.from(cookie).toString('latin1'));
      return get(page, `/cookies?${bytes.map((cookie) => `set=${encodeURIComponent(cookie)}`).join('&')}`);
    };
    const visible = () => page.evaluate(() => document.cookie.split('; ').filter((cookie) => cookie.startsWith('c')).sort().join('; '));
    await setBy('c1=from app; Path=/', 'c2=ü; Max-Age=1000', 'c3=hidden; HttpOnly; Path=/');
    assert.equal(await visible(), 'c1=from app; c2=ü');
    await page.evaluate(() => void (document.cookie = 'c1=from script; path=/'));
    assert.equal(await visible(), 'c1=from script; c2=ü');
    const { c1, c2, c3 } = await get(page, '/cookies');
    assert.equal(c1, 'from script');
    assert.equal(Buffer.from(c2, 'latin1').toString(), 'ü');
    assert.equal(c3, 'hidden');
    // What becomes hidden disappears from the browser, and the other way around.
    await setBy('c1=now hidden; HttpOnly; Path=/', 'c3=now visible; Path=/');
    assert.equal(await visible(), 'c2=ü; c3=now visible');
    await setBy('c1=; Path=/; Max-Age=0', 'c2=; Max-Age=0', 'c3=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    assert.equal(await visible(), '');
    assert.deepEqual(Object.keys(await get(page, '/cookies')).filter((name) => name.startsWith('c')), []);
  });
});

test('streams server-sent events, and tells the app when the page is gone', async () => {
  const before = app.open.size;
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    const delays = await page.evaluate(() => new Promise<number[]>((resolve) => {
      const source = new EventSource('/events?every=100');
      const delays: number[] = [];
      source.onmessage = ({ data }) => {
        delays.push(Date.now() - Number(data.split(' ')[1]));
        if (delays.length === 10) resolve(delays);
      };
    }));
    // Each one arrives when it is sent, and not together with others at the end.
    assert.ok(Math.max(...delays.slice(1)) < 90, `it took ${delays} ms`);
    assert.ok(app.requests.some(({ url, headers }) => url === '/events?every=100' && headers.accept === 'text/event-stream'));
  });
  for (let i = 0; i < 50 && app.open.size > before + 1; i++) await sleep(100);
  assert.ok(app.open.size <= before + 1, `${app.open.size} connections are open, and there were ${before}`);
});

test('an event stream connects again after the app has broken it', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    app.requests.length = 0;
    const events = await page.evaluate(() => new Promise<string[]>((resolve) => {
      const source = new EventSource('/events?every=10&break=3');
      const events: string[] = [];
      source.onopen = () => events.push('open');
      source.onerror = () => events.push(`error ${source.readyState}`);
      source.onmessage = ({ lastEventId }) => {
        events.push(lastEventId);
        if (events.length === 9) resolve(events);
      };
    }));
    assert.deepEqual(events, ['open', '1', '2', '3', 'error 0', 'open', '1', '2', '3']);
    assert.equal(app.requests.at(-1)!.headers['last-event-id'], '3');
  });
});

test('uploads a large file with its length, and downloads one', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    const size = 60 << 20;
    const { hash, ...result } = await page.evaluate(async (size) => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const response = await fetch('/upload', { method: 'PUT', body: bytes });
      return { ...(await response.json()), wanted: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') };
    }, size);
    assert.equal(result.size, size);
    assert.equal(result.length, `${size}`);
    assert.equal(hash, result.wanted);
    const large = await page.evaluate(async () => {
      const start = performance.now();
      const { byteLength } = await (await fetch('/large?mb=100')).arrayBuffer();
      return { byteLength, ms: performance.now() - start };
    });
    assert.equal(large.byteLength, 100 << 20);
    console.log(`  100 MB in ${large.ms.toFixed(0)} ms`);
  });
});

test('makes the app wait while the page does not read', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    const read = await page.evaluate(async () => {
      const { body } = await fetch('/large?mb=4000');
      const reader = body!.getReader();
      let bytes = 0;
      while (bytes < 5 << 20) bytes += (await reader.read()).value!.length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      await reader.cancel();
      return bytes;
    });
    assert.ok(read >= 5 << 20);
  });
});

test('WebSockets behave like real ones', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  app.requests.length = 0;
  const result = await frame.evaluate(async () => {
    const socket = new WebSocket('/echo?x=1', ['one', 'two']);
    const log: string[] = [`${socket.readyState} ${socket.url} ${socket instanceof WebSocket}`];
    let early = '';
    try {
      socket.send('too early');
    } catch (error) {
      early = (error as Error).name;
    }
    await new Promise((resolve) => (socket.onopen = resolve));
    log.push(`${early} ${socket.readyState} ${socket.protocol}`);
    const next = () => new Promise<MessageEvent>((resolve) => socket.addEventListener('message', resolve, { once: true }));
    socket.send('hällo');
    log.push((await next()).data);
    socket.binaryType = 'arraybuffer';
    // They arrive in this order, although reading a Blob takes longer.
    socket.send(new Blob(['blob']));
    socket.send(new Uint8Array([1, 2, 3]).subarray(1));
    const [blob, bytes] = [await next(), await next()];
    log.push(`${new TextDecoder().decode(blob.data)} ${new Uint8Array(bytes.data)}`);
    socket.binaryType = 'blob';
    socket.send(new Uint8Array(1 << 20));
    log.push(`${socket.bufferedAmount} ${((await next()).data as Blob).size}`);
    socket.send('end');
    const { code, reason, wasClean } = await new Promise<CloseEvent>((resolve) => (socket.onclose = resolve));
    log.push(`${code} ${reason} ${wasClean} ${socket.readyState} ${socket.bufferedAmount}`);
    return log;
  });
  assert.deepEqual(result, [
    `0 ${rig.at(8080, '/echo?x=1').replace('http', 'ws')} true`,
    'InvalidStateError 1 one',
    'hällo',
    'blob 2,3',
    `${1 << 20} ${1 << 20}`,
    '4000 as you wish true 3 0',
  ]);
  const { headers } = app.requests.find(({ method }) => method === 'WEBSOCKET')!;
  assert.equal(headers.host, 'localhost:8080');
  assert.equal(headers.origin, 'http://localhost:8080');
});

test('WebSockets fail like real ones', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  const watch = (address: string, message?: string) => frame.evaluate((address, message) => new Promise<string>((resolve) => {
    const events: string[] = [];
    const socket = new WebSocket(address);
    socket.onopen = () => {
      events.push('open');
      if (message) socket.send(message);
    };
    socket.onerror = () => events.push('error');
    socket.onclose = ({ code, wasClean }) => resolve([...events, code, wasClean].join(' '));
  }), address, message);
  assert.equal(await watch('/nothing'), 'error 1006 false');
  assert.equal(await watch('/echo', 'break'), 'open error 1006 false');
  assert.equal(await watch('ws://localhost:3000/echo', 'end'), 'open 4000 true');
  // Not published, so the browser tries it itself.
  assert.equal(await watch('ws://localhost:1/'), 'error 1006 false');
  const thrown = await frame.evaluate(() => ['ftp://x', '/a#b', ''].map((address, i) => {
    try {
      return new WebSocket(address, i === 2 ? ['a', 'a'] : []).url;
    } catch (error) {
      return (error as Error).name;
    }
  }));
  assert.deepEqual(thrown, ['SyntaxError', 'SyntaxError', 'SyntaxError']);
});

test('reaches other published ports by the name localhost', async () => {
  await inTab(rig.at(8080, '/absolute'), async (page) => {
    await waitForText(page, 'other port');
    assert.equal(await page.$eval('#image', (image) => (image as HTMLImageElement).naturalWidth), 17);
    const api = await get(page, 'http://localhost:3000/api', { method: 'POST', body: 'hello' });
    assert.deepEqual({ ...api, cookies: null }, { origin: 'http://localhost:8080', site: 'same-site', cookies: null, body: 'hello' });
    const missing = await page.evaluate(() => fetch('http://localhost:1/').then(() => 'answer', (error) => error.name));
    assert.equal(missing, 'TypeError');
  });
});

test('an app can only do with another one what that one allows', async () => {
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    const console: string[] = [];
    page.on('console', (message) => console.push(message.text()));
    other.requests.length = 0;
    const ask = (target: string, options: RequestInit = {}) =>
      page.evaluate((address, options) => fetch(address, options).then((answer) => answer.text(), (error) => error.name), `http://localhost:3000${target}`, options);
    assert.equal(await ask('/private', { credentials: 'include' }), 'TypeError');
    const blocked = "Access to fetch at 'http://localhost:3000/private' from origin 'http://localhost:8080' has been blocked by CORS policy: ";
    for (let i = 0; i < 50 && !console.some((text) => text.startsWith(blocked)); i++) await sleep(100);
    assert.ok(console.includes(`${blocked}No 'Access-Control-Allow-Origin' header is present on the requested resource.`), console.join('\n'));
    assert.equal(await ask('/private', { method: 'DELETE' }), 'TypeError');
    assert.equal(await ask('/private', { mode: 'no-cors' }), '');
    assert.deepEqual(other.requests.map(({ method }) => method), ['GET', 'OPTIONS', 'GET']);

    const json = { method: 'PUT', body: '{"a":1}', headers: { 'Content-Type': 'application/json' }, credentials: 'include' } as const;
    await page.evaluate(() => void (document.cookie = 'theme=dark'));
    const answer = JSON.parse(await ask('/api', json));
    assert.deepEqual([answer.origin, answer.body, answer.cookies.theme], ['http://localhost:8080', '{"a":1}', 'dark']);

    const load = (name: string, address: string) => page.evaluate((name, address) => new Promise((resolve) => {
      const element = Object.assign(document.createElement(name), { src: address, onload: () => resolve('loaded'), onerror: () => resolve('nothing') });
      document.head.append(element);
    }), name, address);
    assert.equal(await load('img', 'http://localhost:3000/dot.svg'), 'loaded');
    assert.equal(await load('script', 'http://localhost:3000/private'), 'nothing');
  });
});

test('other websites bring no cookies along that are not for them', async (t) => {
  const site = await startApp(website);
  t.after(() => site.close());
  const evil = (path: string) => `http://evil.localhost:${site.port}${path}?to=${encodeURIComponent(rig.at(8080, '/cookies'))}`;
  /** Which cookies the app has got, once the page shows them. */
  const names = async (page: Page | Frame) => {
    await page.waitForFunction(() => document.body?.textContent?.startsWith('{'), { timeout: 15_000 });
    const all = Object.keys(JSON.parse(await page.evaluate(() => document.body.textContent!)));
    return ['strict', 'lax', 'plain', 'seen'].filter((name) => all.includes(name)).join(' ');
  };
  const all = 'strict lax plain seen';
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    const cookies = ['strict=1; HttpOnly; SameSite=Strict', 'lax=1; HttpOnly; SameSite=Lax', 'plain=1; HttpOnly', 'seen=1; SameSite=Strict'];
    await get(page, `/cookies?${cookies.map((cookie) => `set=${encodeURIComponent(`${cookie}; Path=/`)}`).join('&')}`);
  });
  for (const path of ['/', '/silent']) {
    await inTab(evil(path), async (page) => {
      await page.click('a');
      assert.equal(await names(page), 'lax plain', `a link at ${path}`);
    });
    await inTab(evil(path), async (page) => {
      await page.click('button');
      assert.equal(await names(page), '', `a form at ${path}`);
    });
  }
  await inTab(evil('/silent'), async (page) => {
    await page.evaluate(() => void (document.querySelector('a')!.href += `?${'x'.repeat(1_100_000)}`));
    await page.click('a');
    assert.equal(await names(page), 'lax plain', 'an address that is too long for our server');
  });
  // The app is open already in the window that gets the form.
  await inTab(evil('/silent'), async (page) => {
    const opened = new Promise<Page | null>((resolve) => page.once('popup', resolve));
    await page.evaluate((address) => void window.open(address, 'app'), rig.at(8080, '/'));
    const popup = (await opened)!;
    await waitForText(popup, 'Hello');
    await page.evaluate(() => {
      document.forms[0]!.target = 'app';
      document.forms[0]!.submit();
    });
    assert.equal(await names(popup), '', 'a form into a window with the app');
    await popup.close();
  });
  // The user and the app itself get all of them, also in an app that hides where its links and forms are.
  await inTab(rig.at(8080, '/cookies'), async (page) => assert.equal(await names(page), all, 'a typed address'));
  for (const element of ['a', 'button']) {
    await inTab(rig.at(8080, '/silent'), async (page) => {
      await page.waitForSelector(element);
      await page.click(element);
      await page.waitForFunction(() => location.pathname === '/cookies');
      assert.equal(await names(page), all, `its own ${element}`);
      await page.reload();
      assert.equal(await names(page), all, `its own ${element}, loaded again`);
    });
  }
  assert.equal(await names(await show(home, 'http://localhost:8080/cookies')), all, "Cauldron's view");
  await inTab(rig.at(8080, '/'), async (page) => {
    await waitForText(page, 'Hello');
    await get(page, `/cookies?${['strict', 'lax', 'plain', 'seen'].map((name) => `set=${name}=;Max-Age=0;Path=/`).join('&')}`);
  });
});

test('links and forms to localhost lead to the previews', async () => {
  await inTab(rig.at(8080, '/absolute'), async (page) => {
    await waitForText(page, 'other port');
    await Promise.all([page.waitForNavigation(), page.click('#own')]);
    assert.equal(page.url(), rig.at(8080, '/second'));
    await page.goBack();
    await Promise.all([page.waitForNavigation(), page.click('#other')]);
    assert.equal(page.url(), rig.at(3000, '/hello'));
    await page.goBack();
    const opened = new Promise<Page | null>((resolve) => page.once('popup', resolve));
    await page.click('#tab');
    const tab = (await opened)!;
    await waitForText(tab, 'Second');
    assert.equal(tab.url(), rig.at(8080, '/second'));
    await tab.close();
    await Promise.all([page.waitForNavigation(), page.evaluate(() => void (location.href = 'http://localhost:3000/script'))]);
    assert.equal(page.url(), rig.at(3000, '/script'));
    await page.goBack();
    await Promise.all([page.waitForNavigation(), page.click('button')]);
    await waitForText(page, 'yaga');
    assert.equal(page.url(), rig.at(8080, '/account'));
    await page.goto(rig.at(8080, '/logout'));
  });
});

test('follows redirects', async () => {
  await inTab(rig.at(8080, '/redirect?to=/second'), async (page) => {
    await waitForText(page, 'Second');
    assert.equal(page.url(), rig.at(8080, '/second'));
    await page.goto(rig.at(8080, `/redirect?to=${encodeURIComponent('http://localhost:3000/x?y=1')}`));
    assert.equal(page.url(), rig.at(3000, '/x?y=1'));
    await page.goto(rig.at(8080, '/'));
    const answers = await page.evaluate(async () => {
      const ask = async (to: string) => {
        const { url, redirected, status } = await fetch(`/redirect?to=${encodeURIComponent(to)}`);
        return `${new URL(url).pathname} ${redirected} ${status}`;
      };
      return [await ask('/second'), await ask('http://localhost:8080/request'), await ask('http://localhost:3000/api')];
    });
    assert.deepEqual(answers, ['/second true 200', '/request true 200', '/api true 200']);
  });
});

test('works with apps that send strict policies', async () => {
  for (const [target, title] of [['/nonce', 'Nonce'], ['/strict', 'Strict'], ['/gzip', 'Compressed']] as const) {
    const frame = await show(home, `http://localhost:8080${target}`);
    assert.equal(await frame.title(), title);
    assert.equal(await frame.evaluate(() => 'serviceWorker' in navigator), false, `our script did not run in ${target}`);
  }
  // The policy still protects the app: this page allows no scripts of its own.
  const strict = await show(home, 'http://localhost:8080/strict');
  await strict.evaluate(() => {
    const script = document.createElement('script');
    script.textContent = 'window.hacked = true';
    document.body.append(script);
  });
  assert.equal(await strict.evaluate(() => 'hacked' in window), false);
});

test('passes on errors and what is not a page', async () => {
  await inTab(rig.at(8080, '/missing'), async (page) => {
    await page.waitForFunction(() => document.title === 'Not found');
    const status = await page.evaluate(() => fetch('/missing').then(({ status }) => status));
    assert.equal(status, 404);
    const head = await page.evaluate(async () => {
      const response = await fetch('/request', { method: 'HEAD' });
      return [response.status, response.headers.get('content-type'), (await response.text()).length];
    });
    assert.deepEqual(head, [200, 'application/json', 0]);
  });
});

test('tells the view where the app is, and moves it', async () => {
  await show(home, 'http://localhost:8080/');
  const last = () => home.evaluate(() => window.page.states.at(-1));
  const waitFor = (address: string) => home.waitForFunction((address) => window.page.states.at(-1)?.address === address, { timeout: 10_000 }, address);
  await waitFor('http://localhost:8080/');
  const frame = await waitForFrame(home, 'http://localhost:8080/');
  await frame.click('#next');
  await waitFor('http://localhost:8080/second');
  const { title, canGoBack, canGoForward } = (await last())!;
  assert.deepEqual({ title, canGoBack, canGoForward }, { title: 'Second page', canGoBack: true, canGoForward: false });
  await home.evaluate(() => window.page.view.go('back'));
  await waitFor('http://localhost:8080/');
  await home.waitForFunction(() => window.page.states.at(-1)?.canGoForward);
  await home.evaluate(() => window.page.view.go('forward'));
  await waitFor('http://localhost:8080/second');
  await home.evaluate(() => void (window.page.states.length = 0));
  await home.evaluate(() => window.page.view.go('reload'));
  await waitFor('http://localhost:8080/second');
});

test('a page says nothing about itself any more while the next one loads', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  await home.waitForFunction(() => window.page.states.at(-1)?.address === 'http://localhost:8080/', { timeout: 10_000 });
  await frame.evaluate(() => void setTimeout(() => (document.title = 'Still here'), 500));
  await home.evaluate(() => {
    window.page.states.length = 0;
    window.page.view.open('http://localhost:8080/late');
  });
  await home.waitForFunction(() => window.page.states.at(-1)?.title === 'Late', { timeout: 10_000 });
  const titles = await home.evaluate(() => window.page.states.map(({ title }) => title));
  assert.equal(titles.includes('Still here'), false);
});

test('passes Cmd+P on to the view, unless the app has it itself', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  await home.evaluate(() => void (window.page.keys.length = 0));
  await frame.click('body');
  await home.keyboard.down('Meta');
  await home.keyboard.press('p');
  await home.keyboard.press('k');
  await home.keyboard.up('Meta');
  await home.keyboard.press('p');
  await home.waitForFunction(() => window.page.keys.length > 0, { timeout: 5000 });
  await frame.evaluate(() => addEventListener('keydown', (event: KeyboardEvent) => event.metaKey && event.preventDefault()));
  await home.keyboard.down('Meta');
  await home.keyboard.press('p');
  await home.keyboard.up('Meta');
  await sleep(200);
  assert.deepEqual(await home.evaluate(() => window.page.keys), [{ shiftKey: false, metaKey: true }]);
});

test('only Cauldron moves an app, and only to web pages', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  const tell = (page: Page, address: string) => page.evaluate((address) => {
    const message = { type: 'cauldron-preview-do', action: 'open', address };
    document.querySelector('iframe')!.contentWindow!.postMessage(message, '*');
  }, address);
  await tell(home, 'javascript:void (document.title = "changed")');
  await sleep(200);
  assert.notEqual(await frame.title(), 'changed');
  await tell(home, 'http://localhost:8080/json');
  await waitForFrame(home, 'http://localhost:8080/json');

  // Any site can have a frame with the address of a preview.
  await inTab(`http://127.0.0.1:${other.port}/`, async (page) => {
    await page.evaluate((address) => {
      const heard: unknown[] = [];
      addEventListener('message', ({ data }) => heard.push(data));
      Object.assign(window, { heard });
      document.body.innerHTML = `<iframe src="${address}"></iframe>`;
    }, rig.at(8080, '/'));
    const frame = await page.waitForFrame((frame) => frame.url() === rig.at(8080, '/'));
    await frame.waitForFunction(() => document.readyState === 'complete' && document.body.innerText.trim() !== '');
    await tell(page, 'http://localhost:8080/json');
    await sleep(500);
    assert.equal(frame.url(), rig.at(8080, '/'));
    assert.deepEqual(await page.evaluate(() => (window as unknown as { heard: unknown[] }).heard), []);
  });
});

test('an app cannot pass for another page in the address bar', async () => {
  const frame = await show(home, 'http://localhost:8080/');
  await home.evaluate(() => void (window.page.states.length = 0));
  await frame.evaluate(() => {
    for (const address of ['https://example.com/login', 'http://localhost:3000/', 'javascript:alert()']) {
      window.parent.postMessage({ type: 'cauldron-preview', address, title: 'Sign in', canGoBack: false, canGoForward: false }, '*');
    }
    // The page tells about this one itself, and it arrives after the others.
    history.pushState(null, '', '/last');
  });
  await home.waitForFunction(() => window.page.states.at(-1)?.address.endsWith('/last'), { timeout: 10_000 });
  const addresses = await home.evaluate(() => window.page.states.map(({ address }) => address));
  assert.deepEqual(addresses.filter((address) => !address.startsWith('http://localhost:8080/')), []);
});

test('waits for an app that is still starting', async (t) => {
  const late = await startApp(mainApp);
  const { port } = late;
  late.close();
  await home.evaluate((published) => window.page.publish(published), { 8080: app.port, 3000: other.port, 4000: port });
  const site = await startApp(website);
  t.after(() => site.close());
  await inTab(rig.at(4000, '/second'), async (page) => {
    await waitForText(page, 'The app is starting');
    // Another website has opened this one. The page loads itself again, but that does not make it the sender.
    const other = await rig.browser.newPage();
    await other.goto(`http://evil.localhost:${site.port}/silent?to=${encodeURIComponent(rig.at(4000, '/request'))}`);
    await other.click('a');
    await waitForText(other, 'The app is starting');
    // Perhaps nobody starts it again, so this does not say for ever that it is starting.
    await waitForText(page, `Nothing answers at localhost:4000`);
    const again = await startApp(mainApp, port);
    t.after(() => again.close());
    const start = performance.now();
    await waitForText(page, 'Second');
    console.log(`  the page was there ${(performance.now() - start).toFixed(0)} ms after the app`);
    await waitForText(other, '"sec-fetch-site":"cross-site"');
    await other.close();
  });
});

test('says why there is no answer', async (t) => {
  const open = async (onSocket: (socket: Socket) => void) => {
    const server = net.createServer(onSocket);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return (server.address() as AddressInfo).port;
  };
  const database = await open((socket) => socket.end('\0\0\0 I am not HTTP\n'));
  const silent = await open((socket) => void socket.once('data', () => socket.end()));
  await home.evaluate((published) => window.page.publish(published), { 8080: app.port, 3000: other.port, 5432: database, 5433: silent });
  await inTab(rig.at(5432), (page) => waitForText(page, 'This is not a web page'));
  await inTab(rig.at(5433), (page) => waitForText(page, 'The app did not answer'));
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    await home.evaluate((published) => window.page.publish(published), { 3000: other.port });
    await page.reload();
    await waitForText(page, 'Nothing is here yet');
    await home.evaluate((published) => window.page.publish(published), { 8080: app.port, 3000: other.port });
    await waitForText(page, 'Hello');
  });
});

test('pages without an answer tell the view where they are, and load again when it asks', async (t) => {
  let visits = 0;
  const silent = net.createServer((socket) => void socket.once('data', () => (visits++, socket.end())));
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => silent.close());
  const { port } = silent.address() as AddressInfo;
  await home.evaluate((published) => window.page.publish(published), { 8080: app.port, 3000: other.port, 5433: port });
  await show(home, 'http://localhost:5433/orders?all');
  await home.waitForFunction(() => window.page.states.at(-1)?.title === 'The app did not answer', { timeout: 10_000 });
  assert.equal(await home.evaluate(() => window.page.states.at(-1)!.address), 'http://localhost:5433/orders?all');
  const before = visits;
  await home.evaluate(() => window.page.view.go('reload'));
  for (const end = Date.now() + 10_000; visits === before && Date.now() < end; ) await sleep(50);
  assert.ok(visits > before, 'it has asked again');
});

test('goes on after the browser has stopped the service worker', async () => {
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    const session = await page.createCDPSession();
    await session.send('ServiceWorker.enable');
    for (let i = 0; i < 3; i++) {
      await session.send('ServiceWorker.stopAllWorkers');
      assert.equal((await get(page, '/request')).method, 'GET');
    }
    // A WebSocket does not need the service worker once it is open.
    await page.evaluate(() => new Promise<void>((resolve) => {
      const socket = new WebSocket('/echo');
      socket.onopen = () => resolve();
      Object.assign(window, { socket });
    }));
    await session.send('ServiceWorker.stopAllWorkers');
    const echo = await page.evaluate(() => new Promise((resolve) => {
      const { socket } = window as any;
      socket.onmessage = ({ data }: MessageEvent) => resolve(data);
      socket.send('still here');
    }));
    assert.equal(echo, 'still here');
  });
});

test('ends WebSockets when the page or the machine is gone', async () => {
  const count = app.open.size;
  const open = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => {
    const socket = new WebSocket('/echo');
    socket.onopen = () => resolve();
    socket.onclose = ({ code }) => Object.assign(window, { code });
  }));
  const isClosed = async (count: number) => {
    for (let i = 0; i < 50 && app.open.size > count; i++) await sleep(100);
    assert.ok(app.open.size <= count, `${app.open.size} connections are open, and there were ${count}`);
  };
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    for (let i = 0; i < 3; i++) await open(page);
  });
  await isClosed(count + 1);
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    await open(page);
    await home.reload();
    await page.waitForFunction(() => (window as any).code === 1006, { timeout: 5000 });
  });
  await home.close();
  home = await rig.openHome({ 8080: app.port, 3000: other.port });
});

test('ends WebSockets that nobody has closed, or that were closed too early', { timeout: 60_000 }, async () => {
  const are = async (count: number) => {
    for (let i = 0; i < 100 && app.webSockets.size !== count; i++) await sleep(100);
    assert.equal(app.webSockets.size, count);
  };
  await are(0);
  const page = await rig.browser.newPage();
  await page.goto(rig.at(8080));
  await waitForText(page, 'Hello');
  // As React does it with its strict mode: the first one is over before it is open.
  const seen = app.requests.length;
  await page.evaluate(() => new Promise<void>((resolve) => {
    const early = new WebSocket('/echo?early');
    early.close();
    const socket = new WebSocket('/echo');
    socket.onopen = () => resolve();
  }));
  for (let i = 0; i < 20 && app.requests.length < seen + 2; i++) await sleep(100);
  await are(1);
  // Then no event tells the page that it is over.
  page.goto('chrome://crash').catch(() => {});
  await are(0);
  await page.close();
});

test('finds the machine again after its page was closed', async () => {
  const page = await rig.browser.newPage();
  await page.goto(rig.at(8080, '/second'));
  await waitForText(page, 'Second');
  await home.close();
  await page.reload();
  await waitForText(page, 'Cauldron is not open');
  home = await rig.openHome({ 8080: app.port, 3000: other.port });
  await waitForText(page, 'Second');
  await page.close();
});

test('downloads stay as they are', async () => {
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    assert.equal(await page.evaluate(async () => (await fetch('/download')).text()), '<html><head></head>report');
  });
});

test('sends random bytes through unchanged', async () => {
  const bytes = randomBytes(300_000);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await inTab(rig.at(8080), async (page) => {
    await waitForText(page, 'Hello');
    const result = await page.evaluate(async (text) => {
      const form = new FormData();
      form.set('file', new File([Uint8Array.from(atob(text), (character) => character.charCodeAt(0))], 'x.bin'));
      return (await fetch('/upload', { method: 'POST', body: form.get('file') })).json();
    }, bytes.toString('base64'));
    assert.equal(result.hash, hash);
  });
});
