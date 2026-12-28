import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { ApiError, type LoginProtection, type Logins } from '@cauldron/api-client';
import type { Dialog, DialogContent } from '../src/dialog.ts';
import { KeyCookie, type CookieJar } from '../src/key-cookie.ts';
import { fromPassword, newPassword, randomKey } from '../src/keys.ts';
import { askOnce, chooseProtection, isRightKey, lockWhenSafe, openLock, openQuietly, type LockOptions } from '../src/lock.ts';

/** The cookies of a browser, for all of its windows. */
class Browser implements CookieJar {
  readonly cookies = new Map<string, { value: string; rules: string }>();
  readonly #listeners = new Set<() => void>();

  read = () => [...this.cookies].map(([name, { value }]) => `${name}=${value}`).join('; ');
  write = (cookie: string) => {
    const [, name, value, rules] = cookie.match(/^([^=]+)=([^;]*); (.*)$/)!;
    this.cookies.set(name!, { value: value!, rules: rules! });
    this.tell();
  };
  onChange = (call: () => void) => void this.#listeners.add(call);
  tell = () => queueMicrotask(() => this.#listeners.forEach((call) => call()));

  /** The person closes it, and opens it again. */
  restart(): KeyCookie {
    this.#listeners.clear();
    for (const [name, { rules }] of this.cookies) if (!rules.includes('Max-Age')) this.cookies.delete(name);
    return this.window();
  }

  window(): KeyCookie {
    const cookie = new KeyCookie(this, new AbortController().signal);
    cookie.isRight = (key) => isRightKey(logins, key);
    return cookie;
  }
}

let browser: Browser;
let engine: { key: string | undefined; protection: LoginProtection | null; isOpen: boolean; isEmpty: boolean };
let logins: LockOptions['logins'];
let options: LockOptions;
let shown: DialogContent[];
let presses: [string, Record<string, string>?][];
const { signal } = new AbortController();

const dialog: Dialog = {
  async ask(content) {
    if (content.progress) return new Promise(() => {});
    shown.push(content);
    const [button, values = {}] = presses.shift() ?? assert.fail(`Nobody expects ${content.title} ${content.problem ?? ''}`);
    return { button, values };
  },
  close() {},
};

beforeEach(() => {
  [browser, shown, presses] = [new Browser(), [], []];
  engine = { key: undefined, protection: null, isOpen: true, isEmpty: false };
  logins = {
    list: async () => ({ logins: [], lock: engine.protection ? (engine.isOpen ? 'open' : 'closed') : 'none', protection: engine.protection, refusals: [] }) satisfies Logins,
    unlock: async (key) => {
      if (key !== engine.key) throw new ApiError(403, 'This is not the right key');
      engine.isOpen = true;
    },
    protect: async (protection, key) => void Object.assign(engine, { protection, key }),
    startAgain: async () => void Object.assign(engine, { protection: null, key: undefined, isOpen: true, isEmpty: true }),
  };
  options = { logins, cookie: browser.window(), rounds: 3 };
});

/** Everything starts again. */
function restart(): void {
  options = { ...options, cookie: browser.restart() };
  engine.isOpen = false;
}

const choose = (choice: string) => presses.push(['choose', { choice }]);

describe('a password', () => {
  beforeEach(async () => {
    choose('password');
    presses.push(['protect', { password: 'long enough', again: 'long enough' }]);
    await chooseProtection(dialog, options, signal);
  });

  it('is asked for once after each start of the browser', async () => {
    assert.equal(engine.protection!.kind, 'password');
    assert.equal(JSON.stringify(engine).includes('long enough'), false);
    engine.isOpen = false;
    options = { ...options, cookie: browser.window() };
    assert.equal(await openQuietly(options), true, 'after a reload');

    restart();
    assert.equal(await openQuietly(options), false);
    presses.push(['unlock', { password: 'wrong' }], ['unlock', { password: 'long enough' }]);
    assert.equal(await openLock(dialog, engine.protection!, options, signal), true);
    assert.equal(shown.at(-1)!.problem, 'Wrong password.');
    engine.isOpen = false;
    assert.equal(await openQuietly({ ...options, cookie: browser.window() }), true, 'in the next window');
  });

  it('is asked for once, whoever waits for it', async () => {
    const asked: string[] = [];
    const ends: ((answer: boolean | undefined) => void)[] = [];
    const ask = (name: string) => askOnce(() => (asked.push(name), new Promise((resolve) => ends.push(resolve))));
    const [page, push] = [ask('page'), ask('push')];
    ends[0]!(true);
    assert.deepEqual([await page, await push, asked], [true, true, ['page']]);

    // The program of the first question ends, and nobody has answered.
    const [ended, waiting] = [ask('ended'), ask('waiting')];
    ends[1]!(undefined);
    assert.equal(await ended, false);
    await new Promise((resolve) => setTimeout(resolve));
    ends[2]!(false);
    assert.deepEqual([await waiting, asked.slice(1)], [false, ['ended', 'waiting']]);
  });

  it('can wait, and somebody can lose it', async () => {
    restart();
    presses.push(['cancel']);
    assert.equal(await openLock(dialog, engine.protection!, options, signal), false);
    presses.push(['lost'], ['back'], ['lost'], ['delete']);
    assert.equal(await openLock(dialog, engine.protection!, options, signal), true);
    assert.deepEqual([engine.isEmpty, options.cookie.key], [true, undefined]);
  });

  it('goes away again', async () => {
    const other = browser.window();
    choose('none');
    await chooseProtection(dialog, options, signal);
    // Each says what it protects from.
    assert.ok(shown.at(-1)!.fields![0]!.choices!.every(({ about }) => about?.includes('copy of this browser profile')));
    assert.equal(shown.at(-1)!.fields![0]!.value, 'password', 'what it is now');
    await new Promise(setImmediate);
    assert.deepEqual([engine.protection, options.cookie.key, other.key], [null, undefined, undefined]);
  });
});

it('a password that is too short or not the same is none', async () => {
  choose('password');
  presses.push(['protect', { password: 'short', again: 'short' }], ['protect', { password: 'long enough', again: 'long enougj' }], ['cancel'], ['cancel']);
  await chooseProtection(dialog, options, signal);
  assert.match(shown[2]!.problem!, /^At least \d+ characters/);
  assert.match(shown[3]!.problem!, /do not match/);
  assert.equal(engine.protection, null);
});

it('the same password is the same key, on every keyboard', async () => {
  const { protection, key } = await newPassword('caf\u00e9 au lait', 3);
  assert.equal(await fromPassword('cafe\u0301 au lait', protection), key);
  assert.notEqual(await fromPassword('cafe au lait', protection), key);
  assert.notEqual((await newPassword('caf\u00e9 au lait', 3)).key, key, 'another PC cannot try them for everybody at once');
});

describe('the browser’s own key', () => {
  const start = Date.now();
  beforeEach(() => mock.timers.enable({ apis: ['Date'], now: start }));
  afterEach(() => mock.timers.reset());

  it('counts when it is on the disk, and then nobody is asked', async () => {
    choose('browser');
    await chooseProtection(dialog, options, signal);
    assert.equal(engine.protection, null, 'not yet');
    const waits: number[] = [];
    const sleep = async (time: number) => (waits.push(time), mock.timers.setTime(start + 60_000));
    await lockWhenSafe(options, sleep);
    assert.deepEqual([waits, engine.protection!.kind], [[60_000], 'browser']);
    restart();
    assert.equal(await openQuietly(options), true);
    assert.deepEqual(shown.length, 1);
  });

  it('goes on with the next window if the first one was closed too early', async () => {
    choose('browser');
    await chooseProtection(dialog, options, signal);
    const { key } = options.cookie;
    restart();
    mock.timers.setTime(start + 3_600_000);
    await lockWhenSafe(options, () => assert.fail('it has waited already'));
    assert.deepEqual([engine.key, engine.protection!.kind], [key, 'browser']);
  });

  it('comes back if something deletes or changes it while a window is open', async () => {
    options.cookie.keep('stays', randomKey());
    const { key } = options.cookie;
    Object.assign(engine, { key, protection: { kind: 'browser', salt: '', rounds: 0, credential: '' } });
    for (const other of [undefined, 'stays.1.AAAA', 'once.0.', 'nonsense']) {
      browser.cookies.clear();
      if (other) browser.cookies.set('__Host-cauldron-key', { value: other, rules: '' });
      browser.tell();
      await new Promise(setImmediate);
      assert.equal(browser.window().key, key, other);
    }
  });

  it('says so when it is gone, and deletes nothing by itself', async () => {
    options.cookie.keep('stays', randomKey());
    Object.assign(engine, { key: options.cookie.key, protection: { kind: 'browser', salt: '', rounds: 0, credential: '' } });
    browser.cookies.clear();
    restart();
    assert.equal(await openQuietly(options), false);
    presses.push(['cancel']);
    assert.equal(await openLock(dialog, engine.protection!, options, signal), false);
    assert.equal(shown.at(-1)!.title, 'The key to your logins is gone');
    assert.equal(engine.isEmpty, false);
  });
});
