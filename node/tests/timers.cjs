// A timer that sets a long one, itself or in a promise, does not hold up the others that are due together with it.
const started = Date.now();
const act = (name) => () => {
  Promise.resolve().then(() => setTimeout(() => console.log('too late'), 90_000).unref());
  setTimeout(() => console.log('too late'), 100_000).unref();
  console.log(name, Date.now() - started < 5000 ? 'in time' : 'late');
};
setTimeout(act('first'), 10);
setTimeout(act('second, as long as the first'), 10);
setTimeout(act('third, of another length'), 12);
setTimeout(() => { throw new Error('one that fails'); }, 14);
setTimeout(act('the one after it'), 14);
let rounds = 0;
const interval = setInterval(() => {
  act(`round ${++rounds}`)();
  if (rounds === 3) clearInterval(interval);
}, 16);
process.on('uncaughtException', ({ message }) => {
  act(message)();
});
// All of them are due when the loop begins.
while (Date.now() < started + 60);

// A timer that comes from a tick or a promise after another timer does not wait for a far one.
const check = (name, set, next) => {
  const began = Date.now();
  const far = setTimeout(() => {}, 3000);
  setTimeout(() => set(() => setTimeout(() => {
    console.log(name, Date.now() - began < 1500 ? 'in time' : 'late');
    clearTimeout(far);
    next?.();
  }, 20)), 10);
};
setTimeout(() =>
  check('from a tick', (act) => process.nextTick(act), () =>
    check('from a promise', (act) => Promise.resolve().then(act), () =>
      check('from both', (act) => process.nextTick(() => Promise.resolve().then(act))))), 200);
