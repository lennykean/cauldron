// Work done before a timer starts does not count towards the wait.
const { performance } = require('perf_hooks');
const { setTimeout: delay } = require('timers/promises');
const cell = new Int32Array(new SharedArrayBuffer(4));
const work = () => Atomics.wait(cell, 0, 0, 120);

setImmediate(() => {
  let earlier = false;
  setTimeout(() => { earlier = true; }, 10);
  work();
  const start = performance.now();
  setTimeout(async () => {
    const elapsed = performance.now() - start;
    console.log('the short timer ran first', earlier);
    console.log('waited after synchronous work', elapsed >= 70);
    work();
    const nested = performance.now();
    await delay(80);
    console.log('waited inside a timer', performance.now() - nested >= 70);
  }, 80);
});
