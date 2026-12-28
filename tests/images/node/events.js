// The order in which timers, promises and other callbacks run.
const { setTimeout: sleep, setInterval: every } = require('node:timers/promises');

const log = [];
setTimeout(() => log.push('timeout 0'), 0);
setTimeout(() => log.push('timeout 20'), 20);
setImmediate(() => log.push('immediate'));
process.nextTick(() => log.push('next tick'));
Promise.resolve().then(() => log.push('promise'));
queueMicrotask(() => log.push('microtask'));
log.push('synchronous');

async function main() {
  // Not only once: if Node needs more than 100 ms from here to its event loop, all timers come first.
  do await sleep(100); while (!log.includes('immediate'));
  console.log(log.filter((entry) => entry !== 'timeout 0' && entry !== 'immediate'));
  console.log(log.includes('timeout 0'), log.includes('immediate'));

  let ticks = 0;
  for await (const _ of every(5)) if (++ticks === 5) break;
  console.log(ticks);

  const start = performance.now();
  await sleep(50);
  console.log(performance.now() - start >= 49);
  const cancelled = setTimeout(() => console.log('never'), 10);
  clearTimeout(cancelled);
  await sleep(1000, null, { signal: AbortSignal.timeout(20) }).catch((error) => console.log(error.name, error.cause.name));

  const { promise, resolve } = Promise.withResolvers();
  const channel = new MessageChannel();
  channel.port1.onmessage = ({ data }) => resolve(data);
  channel.port2.postMessage({ map: new Map([[1, 'one']]), bytes: new Uint8Array([1, 2]) });
  console.log(await promise);
  channel.port1.close();

  const target = new EventTarget();
  target.addEventListener('hello', (event) => console.log(event.type, event.detail), { once: true });
  target.dispatchEvent(new CustomEvent('hello', { detail: 42 }));
  setTimeout(() => console.log('does not keep the program running'), 100_000).unref();
}

main();
