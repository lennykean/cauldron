// A timer becoming due during a callback still waits for the next batch, past the immediate.
const cell = new Int32Array(new SharedArrayBuffer(4));
const work = (ms) => Atomics.wait(cell, 0, 0, ms);

(async () => {
  await new Promise((done) => {
    const order = [];
    setTimeout(() => {
      order.push('T1a');
      setImmediate(() => order.push('IMM'));
      Promise.resolve().then(() => order.push('MICRO'));
      work(120);
      setTimeout(() => {
        order.push('T3');
        console.log('pause-batch order:', order.join(','));
        done();
      }, 80);
    }, 10);
    setTimeout(() => order.push('T1b'), 10);
    setTimeout(() => order.push('T2'), 80);
    // Two timers of the same length can start on different milliseconds. Let both become due.
    work(25);
  });

  // The second timer has a different length but is due in the same turn.
  await new Promise((done) => {
    const order = [];
    setImmediate(() => {
      setTimeout(() => {
        order.push('L1');
        setImmediate(() => order.push('IMM'));
        Promise.resolve().then(() => order.push('MICRO'));
        work(120);
        setTimeout(() => {
          order.push('T3');
          console.log('cross-list order:', order.join(','));
          done();
        }, 80);
      }, 10);
      setTimeout(() => order.push('L2'), 15);
      setTimeout(() => order.push('T2'), 80);
      work(25);
    });
  });
})();
