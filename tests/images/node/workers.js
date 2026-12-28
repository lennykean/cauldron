// Threads with shared memory.
const { once } = require('node:events');
const { Worker, isMainThread, parentPort, workerData, threadId } = require('node:worker_threads');

const work = {
  add({ shared, count }) {
    const numbers = new Int32Array(shared);
    for (let i = 0; i < count; i++) Atomics.add(numbers, 0, 1);
    parentPort.postMessage(threadId > 0);
  },
  // Waits like a mutex does, with a futex below it.
  wait({ shared }) {
    const numbers = new Int32Array(shared);
    const result = Atomics.wait(numbers, 1, 0, 60_000);
    parentPort.postMessage([result, Atomics.load(numbers, 1)]);
  },
  echo() {
    parentPort.on('message', (message) => {
      if (message === null) process.exit(3);
      parentPort.postMessage(message.buffer ? message.map((n) => n * 2) : message);
    });
  },
  fail() {
    throw new RangeError('in the worker');
  },
  spin() {
    parentPort.postMessage('spinning');
    for (;;);
  },
};

function start(role, data) {
  return new Worker(__filename, { workerData: { role, ...data } });
}

if (isMainThread) main();
else work[workerData.role](workerData);

async function main() {
  const shared = new SharedArrayBuffer(16);
  const adders = Array.from({ length: 4 }, () => start('add', { shared, count: 100_000 }));
  console.log((await Promise.all(adders.map((worker) => once(worker, 'message')))).flat());
  console.log(new Int32Array(shared)[0]);

  const numbers = new Int32Array(shared);
  const waiters = [start('wait', { shared }), start('wait', { shared })];
  const answers = Promise.all(waiters.map((worker) => once(worker, 'message')));
  await Promise.all(waiters.map((worker) => once(worker, 'online')));
  let woken = 0;
  while (woken < 2) {
    woken += Atomics.notify(numbers, 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  console.log((await answers).flat());

  const echo = start('echo');
  echo.postMessage({ nested: [new Date(0), /x/g, 10n] });
  console.log((await once(echo, 'message'))[0]);
  const bytes = new Float64Array([1, 2, 3]);
  echo.postMessage(bytes, [bytes.buffer]);
  console.log((await once(echo, 'message'))[0], bytes.length);
  echo.postMessage(null);
  console.log(await once(echo, 'exit'));

  const [error] = await once(start('fail'), 'error');
  console.log(error.name, error.message);

  const spinner = start('spin');
  await once(spinner, 'message');
  console.log(await spinner.terminate());
}
