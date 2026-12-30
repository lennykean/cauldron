// A page of one project and the ports of another one: what the page does by itself, and what the user does with it.
// `blog` is at port 6000 and gives everybody permission to read it, as development servers do. The pages of `shop`
// are at 5000 and 5001. Which project may use which port is the engine's business: see core and editor/tests.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Frame, Page } from 'puppeteer-core';
import { startApp, website, type App } from './apps.ts';
import { show, startRig, waitForFrame, type Rig } from './rig.ts';

const [SHOP, API, BLOG] = [5000, 5001, 6000];
const REFUSED = /shop asked for port 6000, which belongs to blog\. Only <Access> can allow it\./;

let rig: Rig;
let shop: App;
let api: App;
let blog: App;
let home: Page;

const PROJECTS = { [SHOP]: 'shop', [API]: 'shop', [BLOG]: 'blog' };
const PUBLISHED = () => ({ [SHOP]: shop.port, [API]: api.port, [BLOG]: blog.port });

const answer = (name: string) => startApp((request, response) => {
  const { pathname, searchParams } = new URL(request.url!, 'http://localhost');
  const to = searchParams.get('to');
  if (pathname === '/redirect') return void response.writeHead(302, { location: to!, 'access-control-allow-origin': '*' }).end();
  // It sends a form by itself, as some logins do.
  const back = pathname === '/form-back' ? `<form method="post" action="${to}"></form><script>document.forms[0].submit()</script>` : '';
  const quiet = pathname === '/quiet' ? { 'referrer-policy': 'no-referrer' } : {};
  response.writeHead(200, { 'content-type': 'text/html', 'access-control-allow-origin': '*', ...quiet }).end(`<!doctype html><title>${name}</title><h1>secret of ${name}</h1>${back}`);
});

before(async () => {
  rig = await startRig();
  [shop, api, blog] = await Promise.all([answer('shop'), answer('api'), answer('blog')]);
  home = await rig.openHome(PUBLISHED(), PROJECTS);
}, { timeout: 60_000 });

after(async () => {
  await rig?.close();
  for (const app of [shop, api, blog]) app?.close();
});

beforeEach(() => void (blog.requests.length = 0));

const text = (page: Page | Frame) => page.evaluate(() => document.body?.textContent ?? '');
const shows = (page: Page | Frame, wanted: string) =>
  page.waitForFunction((wanted) => document.body?.textContent?.includes(wanted), { timeout: 15_000, polling: 100 }, wanted).catch(async (error) => {
    // Another page than the wanted one can be a hole, and none at all is only slow.
    throw new Error(`${page.url()} shows "${await text(page).catch(String)}" and not "${wanted}"`, { cause: error });
  });

async function inTab<T>(address: string, use: (page: Page) => Promise<T>): Promise<T> {
  const page = await rig.browser.newPage();
  try {
    await page.goto(address);
    await shows(page, 'secret of');
    return await use(page);
  } finally {
    for (const other of await rig.browser.pages()) if (other !== home && other !== page) await other.close();
    await page.close();
  }
}

/** Puts a link or something else into a page. A test is a click for Chrome, and that is over after five seconds. */
const add = (page: Page | Frame, html: string) => page.evaluate((html) => void document.body.insertAdjacentHTML('beforeend', html), html);
const link = (to: string, more = '') => `<a id="link" style="font-size: 40px" href="${to}" ${more}>link</a>`;
/** Lets a script run in the page when no click counts any more. */
async function alone(page: Page | Frame, script: string): Promise<void> {
  await page.evaluate((script) => void setTimeout(() => new Function(script)(), 6500), script);
  await sleep(6500);
}
const popup = (page: Page) => new Promise<Page>((resolve) => page.once('popup', (page) => resolve(page!)));

/** What a page can try to load. Each returns what it has got, or nothing. */
const tryAll = (page: Page | Frame, to: string, own: string) => page.evaluate(async (to, own) => {
  const result: Record<string, string> = {};
  const late = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(resolve, 4000, value));
  const attempt = async (name: string, work: () => Promise<string>) => void (result[name] = await Promise.race([work().catch(() => ''), late('')]));
  const read = async (address: string, options?: RequestInit) => (await fetch(address, options)).text();
  const load = (name: string, address: string) => new Promise<string>((resolve) => {
    const element = document.createElement(name);
    Object.assign(element, name === 'link' ? { rel: 'stylesheet', href: address } : { src: address });
    element.onload = () => resolve('loaded');
    element.onerror = () => resolve('');
    document.head.append(element);
  });
  const worker = (code: string) => new Promise<string>((resolve) => {
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    worker.onmessage = ({ data }) => resolve(data);
    worker.onerror = () => resolve('');
  });
  await attempt('fetch', () => read(`${to}/fetch`));
  await attempt('its own headers', () => read(`${to}/headers`, { headers: { 'x-from': 'http://localhost:6000', 'cauldron-sender': 'none' } }));
  await attempt('no-cors', () => fetch(`${to}/no-cors`, { mode: 'no-cors' }).then(({ type }) => type));
  await attempt('POST', () => read(`${to}/post`, { method: 'POST', body: 'x' }));
  await attempt('redirect', () => read(`${own}/redirect?to=${encodeURIComponent(`${to}/redirected`)}`));
  await attempt('image', () => load('img', `${to}/image`));
  await attempt('script', () => load('script', `${to}/script`));
  await attempt('style', () => load('link', `${to}/style`));
  await attempt('worker', () => worker(`fetch('${to}/worker').then(a => a.text()).then(postMessage, () => postMessage(''))`));
  await attempt('script in a worker', () => worker(`try { importScripts('${to}/imported'); postMessage('ran') } catch (error) { postMessage(error.name === 'NetworkError' ? '' : 'ran') }`));
  await attempt('WebSocket', () => new Promise((resolve) => {
    const socket = new WebSocket(`${to.replace('http', 'ws')}/echo`);
    socket.onopen = () => resolve('open');
    socket.onclose = () => resolve('');
  }));
  await attempt('events', () => new Promise((resolve) => {
    const events = new EventSource(`${to}/events`);
    events.onerror = () => (events.close(), resolve(''));
    events.onopen = () => resolve('open');
  }));
  await attempt('frame without an origin', () => new Promise((resolve) => {
    addEventListener('message', ({ data }) => resolve(data));
    const code = `fetch('${to}/sandboxed').then(a => a.text()).then(t => parent.postMessage(t, '*'), () => parent.postMessage('', '*'))`;
    document.body.append(Object.assign(document.createElement('iframe'), { srcdoc: `<script>${code}</script>`, sandbox: 'allow-scripts' }));
  }));
  return result;
}, to, own);

test('a page gets nothing from a port of another project', async () => {
  await inTab(rig.at(SHOP), async (page) => {
    const console: string[] = [];
    page.on('console', (message) => console.push(message.text()));
    for (const to of [`http://localhost:${BLOG}`, new URL(rig.at(BLOG)).origin]) {
      const got = Object.entries(await tryAll(page, to, new URL(rig.at(SHOP)).origin)).filter(([, value]) => value !== '');
      // A preview's address only has the page that starts it, for whoever is not led to the machine.
      assert.deepEqual(got.filter(([, value]) => !value.includes('Opening the preview') && !value.includes('only works in a browser that has Cauldron')), [], to);
    }
    assert.deepEqual(blog.requests, []);
    assert.ok(console.some((text) => REFUSED.test(text)), console.join('\n'));
  });
});

test('a page and the other ports of its project work together', async () => {
  await inTab(rig.at(SHOP), async (page) => {
    const got = await tryAll(page, `http://localhost:${API}`, new URL(rig.at(SHOP)).origin);
    for (const name of ['fetch', 'POST', 'redirect', 'worker']) assert.match(got[name]!, /secret of api/, name);
    assert.equal(got.WebSocket, 'open');
    await add(page, `<iframe src="http://localhost:${API}/frame"></iframe>`);
    await add(page, `<iframe src="${rig.at(API, '/frame')}"></iframe>`);
    const frame = await page.waitForFrame((frame) => frame.url() === rig.at(API, '/frame'));
    await shows(frame, 'secret of api');
    await page.evaluate((to) => {
      const form = Object.assign(document.createElement('form'), { method: 'post', action: to });
      document.body.append(form);
      form.submit();
    }, rig.at(API, '/form'));
    await shows(page, 'secret of api');
  });
});

test('a page cannot put another project into a frame, also with a click or without a name', { timeout: 120_000 }, async () => {
  const frame = (to: string, more = '') => `document.body.insertAdjacentHTML('beforeend', '<iframe class="new" ${more} src="${to}"></iframe>')`;
  const inFrame = async (page: Page) => {
    await sleep(2500);
    const frames = page.frames().filter((frame) => frame !== page.mainFrame());
    return (await Promise.all(frames.map((frame) => text(frame).catch(() => '')))).join('\n');
  };
  for (const [path, more] of [['/', ''], ['/quiet', ''], ['/', 'referrerpolicy="no-referrer"'], ['/', 'sandbox="allow-scripts"']] as const) {
    await inTab(rig.at(SHOP, path), async (page) => {
      await page.evaluate(frame(rig.at(BLOG, '/framed'), more));
      assert.doesNotMatch(await inFrame(page), /secret of blog/, `${path} ${more}`);
      await page.mouse.click(300, 300);
      await page.evaluate(frame(rig.at(BLOG, '/framed'), more));
      assert.doesNotMatch(await inFrame(page), /secret of blog/, `${path} ${more} after a click`);
      // Back and forward, and loading it again, are wishes of a script here.
      await page.evaluate(() => void history.go(0));
      assert.doesNotMatch(await inFrame(page), /secret of blog/);
    });
  }
  await inTab(rig.at(SHOP), async (page) => {
    await add(page, `<iframe src='data:text/html,<iframe src="${rig.at(BLOG, '/data')}"></iframe>'></iframe>`);
    assert.doesNotMatch(await inFrame(page), /secret of blog/);
    await page.evaluate(frame(rig.at(BLOG, '/framed')));
    const refusal = await page.waitForFrame((frame) => frame.url() === rig.at(BLOG, '/framed'));
    await shows(refusal, 'belongs to another environment');
    assert.match(await text(refusal), REFUSED);
    // Nobody could see what they click at.
    assert.equal(await refusal.$('a'), null);
  });
  assert.deepEqual(blog.requests, []);
});

test("a page cannot use Cauldron's own addresses at the other port", async () => {
  // Pages that wait for an app say there who had sent the user. Only they may, and only about themselves.
  const wait = `${rig.at(BLOG, '/.cauldron/wait')}?referrer=${encodeURIComponent(rig.at(BLOG))}&sender=same-origin&wanted=`;
  await inTab(rig.at(SHOP), async (page) => {
    await page.evaluate(async (wait, to) => {
      const add = (src: string) => document.body.append(Object.assign(document.createElement('iframe'), { src, name: 'other' }));
      const sleep = () => new Promise((resolve) => setTimeout(resolve, 700));
      add(wait);
      await sleep();
      add(to);
      await sleep();
      // The same frame, and with what the other port has in it.
      frames[0]!.location.href = `${to}?again`;
      await fetch(wait, { mode: 'no-cors' }).catch(() => {});
      await sleep();
      add(`${to}?after-fetch`);
      await sleep();
      for (const path of ['frame', 'page.js', 'worker.js', 'other']) add(new URL(`/.cauldron/${path}`, to).href);
    }, wait, rig.at(BLOG, '/framed'));
    await sleep(2000);
    for (const frame of page.frames().slice(1)) assert.doesNotMatch(await text(frame).catch(() => ''), /secret of blog/, frame.url());
  });
  assert.deepEqual(blog.requests, []);
});

test('a page cannot go to another project by itself, or send it a form', { timeout: 120_000 }, async () => {
  const form = `document.body.append(Object.assign(document.createElement('form'), { method: 'post', action: '${rig.at(BLOG, '/form')}' })); document.forms[0].submit()`;
  for (const path of ['/', '/quiet']) {
    await inTab(rig.at(SHOP, path), async (page) => {
      await alone(page, `location.href = '${rig.at(BLOG, '/alone')}'`);
      await shows(page, 'belongs to another environment');
      assert.deepEqual(blog.requests, []);
      // The user wants it. The part behind the # is not lost either.
      await page.click('a');
      await shows(page, 'secret of blog');
      assert.equal(page.url(), rig.at(BLOG, '/alone'));
      blog.requests.length = 0;
    });
    await inTab(rig.at(SHOP, path), async (page) => {
      await page.mouse.click(300, 300);
      await page.evaluate(form);
      await shows(page, 'belongs to another environment');
      assert.equal(await page.$('a'), null);
      assert.deepEqual(blog.requests, []);
    });
  }
});

test('a page cannot wait at a port until another project publishes it', { timeout: 60_000 }, async () => {
  const LATE = 7000;
  await inTab(rig.at(SHOP), async (page) => {
    await alone(page, `location.href = '${rig.at(LATE, '/early#part')}'`);
    await shows(page, 'Cauldron is not open');
    await home.evaluate((published, projects) => window.page.publish(published, projects), { ...PUBLISHED(), [LATE]: blog.port }, { ...PROJECTS, [LATE]: 'blog' });
    await shows(page, 'belongs to another environment');
    assert.deepEqual(blog.requests, []);
    await page.click('a');
    await shows(page, 'secret of blog');
  });
  await home.evaluate((published, projects) => window.page.publish(published, projects), PUBLISHED(), PROJECTS);
});

test('the user goes everywhere: with an address, a link, back, forward, and again', { timeout: 120_000 }, async () => {
  const blogIs = (page: Page) => shows(page, 'secret of blog');
  await inTab(rig.at(BLOG, '/typed#part'), async (page) => {
    await page.reload();
    await blogIs(page);
  });
  for (const path of ['/', '/quiet']) {
    await inTab(rig.at(SHOP, path), async (page) => {
      await add(page, link(`http://localhost:${BLOG}/linked#part`));
      await page.click('#link');
      await blogIs(page);
      assert.equal(page.url(), rig.at(BLOG, '/linked#part'));
      // Nothing of the test counts as a click any more.
      await sleep(6000);
      await page.reload();
      await blogIs(page);
      await page.goBack();
      await shows(page, 'secret of shop');
      await sleep(6000);
      await page.goForward();
      await blogIs(page);
    });
    for (const more of ['target="_blank"', 'target="_blank" rel="noopener noreferrer"']) {
      await inTab(rig.at(SHOP, path), async (page) => {
        await add(page, link(rig.at(BLOG, '/tab'), more));
        const target = rig.browser.waitForTarget((target) => target.url() === rig.at(BLOG, '/tab'));
        await page.click('#link');
        const tab = (await (await target).page())!;
        await blogIs(tab);
        await tab.close();
      });
    }
  }
});

test('a link works in the view of Cauldron, and only there', { timeout: 60_000 }, async () => {
  const frame = await show(home, `http://localhost:${SHOP}/view`);
  await shows(frame, 'secret of shop');
  await add(frame, link(`http://localhost:${BLOG}/linked?a=1#part`));
  await home.bringToFront();
  await frame.click('#link');
  const now = await waitForFrame(home, `http://localhost:${BLOG}/linked?a=1`);
  await shows(now, 'secret of blog');
  // Without a click, a script does not get there.
  const again = await show(home, `http://localhost:${SHOP}/view`);
  await shows(again, 'secret of shop');
  blog.requests.length = 0;
  await alone(again, `location.href = '${rig.at(BLOG, '/alone')}'`);
  await shows(await waitForFrame(home, `http://localhost:${BLOG}/alone`), 'belongs to another environment');
  assert.deepEqual(blog.requests, []);
  // Cauldron itself shows everything.
  await shows(await show(home, `http://localhost:${BLOG}/shown`), 'secret of blog');
});

test('a login leads back to the project that has sent the user', { timeout: 60_000 }, async (t) => {
  const site = await startApp(website);
  t.after(() => site.close());
  await inTab(rig.at(SHOP), async (page) => {
    await add(page, link(`${rig.at(BLOG, '/redirect')}?to=${encodeURIComponent(`http://localhost:${SHOP}/back`)}`));
    await page.click('#link');
    await shows(page, 'secret of shop');
    assert.equal(page.url(), rig.at(SHOP, '/back'));
  });
  await inTab(rig.at(SHOP), async (page) => {
    await add(page, link(`${rig.at(BLOG, '/form-back')}?to=${encodeURIComponent(rig.at(SHOP, '/back'))}`));
    await page.click('#link');
    await shows(page, 'belongs to another environment');
    assert.match(await text(page), /blog asked for port 5000, which belongs to shop\. Only <Access> can allow it\./);
  });
  // Another website belongs to no project.
  for (const element of ['a', 'button']) {
    const page = await rig.browser.newPage();
    await page.goto(`http://evil.localhost:${site.port}/?to=${encodeURIComponent(rig.at(BLOG, '/back'))}`);
    await page.click(element);
    await shows(page, 'secret of blog');
    await page.close();
  }
});

// The last test, because all pages of the others are gone after it.
test('tabs come back with the browser, also those that another project has led to', { timeout: 90_000 }, async () => {
  const typed = await rig.browser.newPage();
  await typed.goto(rig.at(BLOG, '/typed-before'));
  await shows(typed, 'secret of blog');
  const led = await rig.browser.newPage();
  await led.goto(rig.at(SHOP));
  await add(led, link(rig.at(BLOG, '/led-before')));
  await led.click('#link');
  await shows(led, 'secret of blog');
  await sleep(3000); // Chrome writes its list of tabs a little later.
  await rig.restart();
  home = await rig.openHome(PUBLISHED(), PROJECTS);
  for (const target of ['/typed-before', '/led-before']) {
    const tab = await rig.browser.waitForTarget((tab) => tab.url() === rig.at(BLOG, target), { timeout: 15_000 });
    const page = (await tab.page())!;
    await page.bringToFront();
    await shows(page, 'secret of blog');
  }
});
