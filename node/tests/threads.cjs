// `worker_threads`: messages, what they can hold, threads that sleep, and how threads end.
const threads = require('worker_threads');
const { Worker, MessageChannel, MessagePort, BroadcastChannel, isMainThread, receiveMessageOnPort, parentPort, workerData, threadId } = threads;
const once = (emitter, name) => new Promise((done) => emitter.once(name, done));
const log = (...args) => console.log(...args);
const start = (act, options = {}) => new Worker(`const threads = require('worker_threads'); const { parentPort, workerData } = threads; (${act})();`, { eval: true, ...options });
/** What a thread says until its end. */
const listen = async (name, worker) => {
  const said = [];
  worker.on('online', () => said.push('online')).on('message', (value) => said.push(value)).on('error', (error) => said.push([error.name, error.code, error.message]));
  log(name, said, await once(worker, 'exit').then((code) => (log(name, 'ends with', code), code)));
};

if (!isMainThread) {
  // This file is also a thread.
  parentPort.postMessage([threadId, workerData.list, process.argv.slice(2), process.execArgv, __filename, require.main === module, process.pid === workerData.pid, process.cwd(), threads.threadName]);
  parentPort.once('message', (value) => { parentPort.postMessage(value); parentPort.close?.(); });
  return;
}

const tests = {
  async file() {
    const worker = new Worker(__filename, { workerData: { pid: process.pid, list: [1, 2] }, argv: ['a', 1], name: 'one' });
    log(worker.threadId, worker.threadName);
    log(await once(worker, 'message'));
    worker.postMessage('and back');
    log(await once(worker, 'message'), await once(worker, 'exit'), worker.threadId);
  },
  async values() {
    const worker = start(() => parentPort.on('message', (value) => (value === 'end' ? process.exit(7) : parentPort.postMessage(value))));
    const cycle = { name: 'cycle' }; cycle.self = cycle;
    const twice = { a: 1 };
    for (const value of [undefined, null, 1.5, -0, 10n ** 30n, 'text ü 😀', [1, , 3], { a: { b: [new Date(5), /x/gi] } }, new Map([[{ k: 1 }, new Set([1, 'b'])]]),
      new Uint8Array([1, 2, 3]), new Float64Array([1.5]).buffer, Buffer.from('buffer'), cycle, [twice, twice], new RangeError('wrong', { cause: 'reason' }), Object.assign(new Error('own'), { code: 'X' }), new (class A { x = 1; })()]) {
      worker.postMessage(value);
      const back = await once(worker, 'message');
      // The last line of a stack is another one in a browser.
      log(back instanceof Error ? [back.name, back.message, back.cause, back.code, back.stack === value.stack] : back);
    }
    const large = new Uint8Array(3_000_000).fill(7);
    worker.postMessage(large, [large.buffer]);
    const back = await once(worker, 'message');
    log(large.length, back.length, back[2_999_999]);
    for (const value of [() => {}, Symbol('s'), { f() {} }, new WeakMap(), Promise.resolve()]) {
      try { worker.postMessage(value); } catch (error) { log(error.name, error.code, error.message); }
    }
    worker.postMessage('end');
    log(await once(worker, 'exit'));
  },
  async shared() {
    const numbers = new Int32Array(new SharedArrayBuffer(8));
    const worker = start(() => {
      const { numbers } = workerData;
      Atomics.wait(numbers, 0, 0);
      Atomics.add(numbers, 1, 5);
      parentPort.postMessage(numbers);
    }, { workerData: { numbers, again: numbers } });
    await once(worker, 'online');
    Atomics.store(numbers, 0, 1); Atomics.notify(numbers, 0);
    const same = await once(worker, 'message');
    Atomics.add(numbers, 1, 1);
    log(numbers, same, await once(worker, 'exit'));
    const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
    await listen('module', start(() => parentPort.postMessage(workerData instanceof WebAssembly.Module), { workerData: module }));
  },
  // What synckit and others do: a call that waits for a thread.
  async sleeping() {
    const { port1: ours, port2: theirs } = new MessageChannel();
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const worker = start(() => {
      const { flag, port } = workerData;
      parentPort.on('message', async ({ id, text }) => {
        const result = await new Promise((done) => setTimeout(done, 5, text.toUpperCase()));
        port.postMessage({ id, result });
        Atomics.add(flag, 0, 1);
        Atomics.notify(flag, 0);
      });
    }, { workerData: { flag, port: theirs }, transferList: [theirs] });
    worker.unref();
    for (let id = 1; id < 6; id++) {
      worker.postMessage({ id, text: `call ${id}` });
      // Says 'not-equal' and not 'ok' if the other thread was quicker.
      log(Atomics.wait(flag, 0, id - 1, 20000) !== 'timed-out', receiveMessageOnPort(ours));
    }
    log(receiveMessageOnPort(ours));
    // This thread sleeps while the other one starts and ends.
    const started = start(() => { workerData[0] = 1; Atomics.notify(workerData, 0); }, { workerData: new Int32Array(new SharedArrayBuffer(4)) });
    log(await once(started, 'exit'), await worker.terminate());
    ours.close();
  },
  async ports() {
    // Messages that wait in a port go with it, and the two ends can be in two threads.
    const { port1, port2 } = new MessageChannel();
    port1.postMessage('waiting'); port1.postMessage({ still: 'waiting' });
    const say = () => { workerData.port.on('message', (value) => { parentPort.postMessage([workerData.name, value]); if (value === 'last') workerData.port.close(); else if (workerData.first) workerData.port.postMessage('last'); }).on('close', () => parentPort.postMessage('closed')); if (workerData.first) workerData.port.postMessage('hello'); };
    const one = start(say, { workerData: { name: 'one', port: port2 }, transferList: [port2] });
    log(await once(one, 'message'), await once(one, 'message'));
    port1.postMessage('last');
    await once(one, 'exit'); await new Promise((done) => setTimeout(done, 20));
    port1.on('message', log); port1.postMessage('nobody');
    const between = new MessageChannel();
    const two = start(say, { workerData: { name: 'two', port: between.port1, first: true }, transferList: [between.port1] });
    const said = []; two.on('message', (value) => said.push(value));
    const three = start(() => { workerData.port.once('message', (value) => { parentPort.postMessage(value); workerData.port.postMessage('from three'); workerData.port.once('message', (last) => { parentPort.postMessage(last); workerData.port.close(); }); }); }, { workerData: { port: between.port2 }, transferList: [between.port2] });
    three.on('message', (value) => said.push(['three', value]));
    await Promise.all([once(two, 'exit'), once(three, 'exit')]);
    log(said.map(String).sort());
    const lost = new MessageChannel();
    try { one.postMessage(lost.port1); } catch (error) { log(error.message); }
    const { port1: self } = new MessageChannel();
    try { self.postMessage(1, [self]); } catch (error) { log(error.name, error.message); }
  },
  async channels() {
    const here = new BroadcastChannel('x');
    const heard = [];
    here.onmessage = ({ data }) => heard.push(data);
    const act = () => { const channel = new threads.BroadcastChannel('x'); channel.onmessage = ({ data }) => { if (data !== 'go') return; channel.postMessage(`from ${workerData}`); channel.close(); }; parentPort.postMessage('ready'); };
    const all = [1, 2].map((workerData) => start(act, { workerData }));
    await Promise.all(all.map((worker) => once(worker, 'message')));
    here.postMessage('go');
    await Promise.all(all.map((worker) => once(worker, 'exit')));
    await new Promise((done) => setTimeout(done, 20));
    here.close(); log(heard.sort());
  },
  async ends() {
    await listen('throws', start(() => { throw new TypeError('thrown'); }));
    await listen('rejects', start(async () => { throw new Error('rejected'); }));
    await listen('exits', start(() => { process.on('exit', (code) => parentPort.postMessage(`exit ${code}`)); process.exit(3); }));
    await listen('exit code', start(() => { process.exitCode = 4; }));
    await listen('missing', new Worker('/tests/none.js'));
    const busy = start(() => { parentPort.postMessage('busy'); for (;;); });
    await once(busy, 'message');
    log('busy', await busy.terminate(), await busy.terminate());
    const asleep = start(() => { parentPort.postMessage('asleep'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
    await once(asleep, 'message');
    log('asleep', await asleep.terminate());
    try { new Worker('relative.js'); } catch (error) { log(error.code); }
    try { start(() => {}, { execArgv: ['--nothing'] }); } catch (error) { log(error.code); }
  },
  async process() {
    process.chdir('/tests');
    await listen('process', start(() => {
      const refused = (act) => { try { act(); } catch (error) { return error.code; } };
      parentPort.postMessage([process.cwd(), process.env.ONLY, process.env.PATH, refused(() => process.chdir('/')), refused(() => process.abort()), threads.isMainThread, threads.getEnvironmentData('x')]);
      parentPort.postMessage([require('fs').readFileSync('/tests/threads.cjs', 'utf8').length > 0, require('child_process').execFileSync('echo', ['from a program']).toString()]);
    }, { env: { ONLY: 'this' } }));
    threads.setEnvironmentData('x', 'data');
    process.env.COPIED = 'yes';
    await listen('copy', start(() => { parentPort.postMessage([process.env.COPIED, threads.getEnvironmentData('x')]); process.env.COPIED = 'changed'; }));
    log(process.env.COPIED);
    const output = start(() => { console.log('to stdout'); console.error('to stderr'); process.stdin.on('data', (data) => console.log(`got ${data}`)); }, { stdout: true, stderr: true, stdin: true });
    const texts = ['', '']; output.stdout.on('data', (data) => (texts[0] += data)); output.stderr.on('data', (data) => (texts[1] += data));
    output.stdin.end('input'); await once(output, 'exit'); log(texts);
    const plain = start(() => console.log('through the parent')); await once(plain, 'exit');
  },
  async many() {
    // Nothing of a thread stays behind.
    const count = () => require('child_process').execSync('ps -o args').toString().split('\n').filter((line) => line.includes('/calls')).length;
    const before = count();
    for (let round = 0; round < 3; round++) {
      const all = Array.from({ length: 4 }, () => start(() => { for (let i = 0; ; i++) parentPort.postMessage('x'.repeat(i % 300)); }));
      await Promise.all(all.map((worker) => once(worker, 'message')));
      log(await Promise.all(all.map((worker) => worker.terminate())));
    }
    await new Promise((done) => setTimeout(done, 500));
    log('more programs than before:', count() - before);
  },
  async nested() {
    await listen('nested', start(() => {
      const inner = new threads.Worker('const { parentPort, threadId } = require("worker_threads"); parentPort.postMessage(threadId > 1); setInterval(() => {}, 1000);', { eval: true });
      inner.on('message', (value) => { parentPort.postMessage(value); inner.terminate().then((code) => parentPort.postMessage(code)); });
    }));
    await listen('module', new Worker(new URL('data:text/javascript,import { parentPort } from "worker_threads"; parentPort.postMessage(await Promise.resolve("module"));')));
    const all = await Promise.all(Array.from({ length: 6 }, (_, i) => { const worker = start(() => { let sum = 0; for (let i = 0; i < 1e6; i++) sum += i; parentPort.postMessage(sum + workerData); }, { workerData: i }); return once(worker, 'message'); }));
    log(all);
  },
};

(async () => {
  for (const [name, test] of Object.entries(tests)) {
    if (process.argv[2] && process.argv[2] !== name) continue;
    log(`--- ${name}`);
    await test();
  }
  // The end of the first thread is the end of all.
  start(() => setInterval(() => {}, 1000)).unref();
})();
