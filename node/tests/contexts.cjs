// `AsyncLocalStorage` and everything that a context has to survive.
const { AsyncLocalStorage, AsyncResource, executionAsyncResource } = require('async_hooks');
const store = new AsyncLocalStorage();
const log = (name) => console.log(name, store.getStore());
const later = (value, time = 1) => new Promise((done) => setTimeout(done, time, value));
const never = (time = 1) => new Promise((_, fail) => setTimeout(() => fail(new Error('no')), time));
const tests = {
  async simple() { log('a'); await later(); log('b'); await null; log('c'); },
  async nested() { log(await (await later(later('nested')))); log([await later(1), await later(2)].join()); },
  arrow: async () => (await later(), log('arrow'), await later()),
  object: async () => ({ value: await later(1), log: log('object') }),
  async failing() {
    try { await never(); } catch { log('catch'); } finally { log('finally'); }
    try { await never(); } catch ({ message }) { log(message); await later(); log('after'); }
    try { try { await never(); } finally { log('inner finally'); await later(); log('inner after'); } } catch { log('outer catch'); }
  },
  async sync() {
    try { store.enterWith('entered'); throw 1; } catch { log('sync catch'); }
    await later(); log('still');
  },
  async loops() {
    async function* count() { for (let i = 0; i < 3; i++) { await later(); log('in generator'); yield i; log('after yield'); } }
    for await (const i of count()) { log(`round ${i}`); if (i === 1) continue; await later(); log(`end ${i}`); }
    log('after loop');
    outer: for await (const i of [later(1), later(2)]) for await (const j of [later(3), later(4)]) { log(`${i} ${j}`); if (j === 3) continue outer; }
    log('after loops');
    for await (const i of [later(1), later(2)]) if (i === 1) break
    log('after break');
    try { for await (const i of [later(1), never(3)]) log(i); } catch { log('loop fails'); }
    try { for await (const i of count()) throw i; } catch (i) { log(`thrown ${i}`); }
  },
  async switches() {
    'use strict'
    switch (await later(2)) {
      case 2:
        log('case')
        await later()
        log('case after')
    }
    label: { await later(); if (this) break label; log('not here'); }
    log(await later('x') + await later('y')); log(await later(0) || await later('or'));
  },
  async then() {
    await later().then(() => log('then')).then(async () => { await later(); log('then after'); });
    await never().catch(() => log('catch()')).finally(() => log('finally()'));
    await Promise.all([1, 2].map(async (i) => { await later(i, 40 * (3 - i)); store.enterWith(`own ${i}`); await later(); log(`all ${i}`); }));
    log('after all');
    const thenable = { then(done) { log('thenable'); setTimeout(done, 1, 5); } };
    log(await thenable);
  },
  async sources() {
    const { promisify } = require('util'), fs = require('fs'), events = require('events'), { pipeline } = require('stream/promises'), { Readable } = require('stream');
    await promisify(setImmediate)(); log('immediate');
    await fs.promises.readFile(__filename); log('promise of a file');
    await new Promise((done) => fs.stat(__filename, () => { log('callback of a file'); done(); }));
    await new Promise((done) => process.nextTick(() => { log('tick'); done(); }));
    await new Promise((done) => queueMicrotask(() => { log('microtask'); done(); }));
    const emitter = new events(); setTimeout(() => emitter.emit('x'), 1); await events.once(emitter, 'x'); log('event');
    await pipeline(Readable.from(['a', 'b']), async function* (source) { for await (const part of source) { log(`part ${part}`); yield part; } }, async (source) => { for await (const part of source) log(`got ${part}`); });
    log('pipeline'); await require('timers/promises').setTimeout(1); log('timers');
    await new Promise((done) => require('child_process').execFile('true', () => { log('program'); done(); }));
  },
  async modules() {
    globalThis.store = store; globalThis.later = later;
    // A module that waits, and imports with names that are replaced.
    const code = `import { AsyncLocalStorage as Storage } from 'async_hooks'; import * as util from 'node:util'; import fs, { existsSync } from 'fs';
      export let changes = 1; await later()
      await later(2); console.log('module', store.getStore(), typeof Storage, typeof util.inspect, existsSync('/none'));
      for await (const i of [later(1)]) changes += i; export default await later('default');
      export const work = async () => { try { await fs.promises.readFile('/none'); } catch { console.log('in module', store.getStore()); } return changes; };
      export async function fails() { await later(); await later(); throw new Error('of module'); }`;
    const { default: value, work, fails } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
    log(value); log(await work());
    await fails().catch(({ stack }) => console.log(stack.split('\n')[1].replace(/data:.*(:\d+:\d+)/, '$1')));
    const vm = require('vm');
    await vm.runInThisContext('(async () => { await later(); console.log("script", store.getStore()); })')();
    await vm.compileFunction('return (async () => { await later(); console.log("function", store.getStore()); })()')();
    log(await eval('(async () => (await later(), "eval"))()'));
  },
  async others() {
    const bound = store.run('bound', () => AsyncResource.bind(async () => { log('bound'); await later(); log('bound after'); }));
    await store.run('other', bound); log('back');
    await store.exit(async () => { await later(); log('exit'); }); log('back');
    const snapshot = store.run('snapshot', () => AsyncLocalStorage.snapshot()); await later(); snapshot(() => log('snapshot'));
    class A { static async #x() { await later(); log('static'); } static x = () => A.#x(); async 'a b'(v = async () => { await later(); log('default'); }) { await v(); log('method'); } get [store.getStore()]() { return 1; } }
    await A.x(); await new A()['a b']();
  },
};
(async () => {
  for (const [name, test] of Object.entries(tests)) { console.log(`--- ${name}`); await store.run(name, test); log('outside'); }
  console.log('--- at the same time');
  const seen = await Promise.all(Array.from({ length: 50 }, (_, i) => store.run(i, async () => {
    for (let round = 0; round < 5; round++) { await (round % 2 ? later(0, i % 3) : null); if (store.getStore() !== i) return `${i} is ${store.getStore()}`; }
    return 'good';
  })));
  console.log([...new Set(seen)]);
  const where = async () => { await later(); throw new Error('here'); };
  await where().catch(({ stack }) => console.log(stack.split('\n').slice(0, 2).join('\n')));
})();
