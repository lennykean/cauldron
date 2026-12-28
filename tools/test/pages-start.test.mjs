// node --test tools/test/pages-start.test.mjs
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const start = readFileSync(new URL('../pages/start.js', import.meta.url), 'utf8');
const href = 'https://example.test/repo/?project=shop#view';
const scope = new URL('.', href).href;
const scriptURL = new URL('cauldron-isolate.js?v=VERSION', scope).href;

// Model a navigation without a controller. A repeat registration can return
// an already active worker without firing another controllerchange.
async function visit(state, workerState = 'activated', url = scriptURL) {
  const worker = Object.assign(new EventTarget(), { scriptURL: url, state: workerState });
  const workers = Object.assign(new EventTarget(), {
    controller: null,
    register: async () => ({ scope, active: worker }),
  });
  const history = {
    state,
    replaceState(value) { this.state = value; },
  };
  const reloads = [];
  const window = new EventTarget();
  let timeout, warning, button, cause;
  const done = runInNewContext(start, {
    URL, AbortController, window,
    location: { href, reload() { reloads.push(this.href); } },
    isSecureContext: true, crossOriginIsolated: false,
    navigator: { serviceWorker: workers },
    history,
    console: { error(message, error) { cause = error; } },
    document: {
      createElement: () => ({ setAttribute() {} }),
      body: { replaceChildren(message, reload) { warning = message.textContent; button = reload; } },
    },
    setTimeout(callback) { timeout = callback; },
    clearTimeout() { timeout = undefined; },
  });
  await new Promise(resolve => setImmediate(resolve));
  timeout?.();
  await done;
  return { reloads, history, warning, button, workers, worker, cause, window };
}

test('An already active Pages worker needs only a normal reload after a bypassed navigation', async () => {
  const { history, reloads, warning } = await visit({ project: 'shop' });
  assert.deepEqual(reloads, [href], warning);
  assert.deepEqual({ ...history.state }, { project: 'shop', cauldronIsolationReload: true });
});

test('A second unisolated navigation stops and manual Reload clears only the retry marker', async () => {
  const { history, reloads, warning, button } = await visit({ project: 'shop', cauldronIsolationReload: true });
  assert.deepEqual(reloads, []);
  assert.equal(warning, 'Shared memory is unavailable.');
  button.onclick();
  assert.deepEqual(reloads, [href]);
  assert.deepEqual({ ...history.state }, { project: 'shop' });
});

test('A stalled Pages worker leaves no listeners after the startup timeout', async () => {
  const { workers, worker, warning, reloads, cause } = await visit(null, 'activating');
  assert.equal(cause.message, 'Service worker timeout');
  assert.equal(warning, 'Cauldron could not start.');
  assert.deepEqual(reloads, []);
  assert.equal(getEventListeners(workers, 'controllerchange').length, 0);
  assert.equal(getEventListeners(worker, 'statechange').length, 0);
});

test('An active worker from an older release cannot trigger a reload', async () => {
  const { workers, reloads, cause } = await visit(null, 'activated', scriptURL + '-old');
  assert.equal(cause.message, 'Service worker timeout');
  assert.deepEqual(reloads, []);
  assert.equal(getEventListeners(workers, 'controllerchange').length, 0);
});

test('Each cache restore of the unisolated page retries once and keeps the history guard', async () => {
  const { window, reloads, history } = await visit(null);
  const show = persisted => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  show(false);
  assert.deepEqual(reloads, [href]);
  show(true);
  assert.deepEqual(reloads, [href, href]);
  assert.equal(history.state.cauldronIsolationReload, true);
  show(true);
  assert.deepEqual(reloads, [href, href, href]);
  const next = await visit(history.state);
  assert.deepEqual(next.reloads, []);
  assert.equal(next.warning, 'Shared memory is unavailable.');
});
