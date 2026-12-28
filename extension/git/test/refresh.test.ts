// When Git looks at the files again after something has changed.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { Refresh } from '../src/refresh.ts';

describe('Git looks', () => {
  /** When it looked, in milliseconds. Each look takes `duration`. */
  let looks: number[];
  let duration: number;
  let refresh: Refresh;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    [looks, duration] = [[], 20];
    refresh = new Refresh({
      root: '/shop',
      dotGit: { path: '/shop/.git' },
      whenIdleAndFocused: async () => {},
      checkIgnore: async (paths) => new Set(paths.filter((path) => path.startsWith('/shop/dist'))),
      async status() {
        looks.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, duration));
      },
    });
  });
  afterEach(() => mock.timers.reset());

  /** Lets time pass, with everything that happens in it. */
  async function wait(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += 10) {
      mock.timers.tick(10);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it('at once, and once for many changes', async () => {
    for (let file = 0; file < 5; file++) void refresh.changedIn(`/shop/src/${file}`);
    await wait(1000);
    assert.equal(looks.length, 1);
    assert.ok(looks[0]! <= 10, `after ${looks[0]} ms`);
  });

  it('again when something has changed while it looked, after a pause as long as three looks', async () => {
    void refresh.changedIn('/shop/src');
    await wait(20);
    void refresh.changedIn('/shop/src');
    await wait(1000);
    assert.equal(looks.length, 2);
    duration = 400;
    void refresh.changedIn('/shop/src');
    await wait(500);
    // A build writes all the time.
    for (let time = 0; time < 300; time++) {
      void refresh.changedIn('/shop/src');
      await wait(10);
    }
    const pauses = looks.slice(3).map((at, index) => at - looks[index + 2]!);
    assert.ok(pauses.every((pause) => pause >= 1600 && pause < 1800), `${pauses}`);
  });

  it('later at what it ignores', async () => {
    void refresh.changedIn('/shop/dist/assets');
    await wait(4000);
    assert.deepEqual(looks, []);
    await wait(1500);
    assert.equal(looks.length, 1);
    // One look is enough for both.
    void refresh.changedIn('/shop/dist');
    await wait(1000);
    void refresh.changedIn('/shop/src');
    await wait(10_000);
    assert.equal(looks.length, 2);
  });

  it('at once at a commit, although `.git` is never part of the project', async () => {
    void refresh.changedIn('/shop/.git/HEAD');
    await wait(200);
    assert.equal(looks.length, 1);
  });
});
