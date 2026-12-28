// Run the real loop one step at a time. No browser messages or wall-clock time enter this test.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

let time = 0;
let step: () => void;
let onPoll: () => void;
let onBeforeExit: () => void;
const trace: string[] = [];

// The clock, browser turns and pending work used by loop.ts.
export const now = () => time;
export const begin = (next: () => void) => { step = next; };
export const endTurn = () => trace.push('yield');
export const goOnWithAnswers = () => onPoll();
export const sleep = (ms: number) => {
  trace.push(`sleep ${ms}`);
  return new Promise<void>(() => {});
};
export const hasTicks = () => false;
export const enterScope = (_id: number, _trigger: number, _resource: unknown, _frame: unknown, act: () => void) => act();
export const Immediates = { Count: 0, RefCount: 1, IsOutstanding: 2 };
export const Exit = { HasCode: 0, Code: 1, IsExiting: 2 };
export const environment = {
  immediates: [0, 0, 0],
  exit: [0, 0, 0],
  process: {
    emit(event: string) {
      trace.push(event);
      if (event === 'beforeExit') onBeforeExit();
    },
  },
  onTimers: (_now: number) => 0,
};
export const exit = (code: number) => trace.push(`exit ${code}`);
function nothing() {}
export { nothing as takeEvents, nothing as lookForMail, nothing as rest, nothing as goOn };
function unused() { assert.fail('Unexpected system call'); }
export { unused as call, unused as watchEvents, unused as wake, unused as clearContexts };
export const SYS = {}, SMALL = 0, STAT = 0, EVENTS = 0, view = undefined;

let sequence = 0;
async function freshLoop() {
  const url = new URL('../src/loop.ts', import.meta.url);
  url.search = `?${++sequence}`; // Each loop starts with fresh queues and clock.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url.href && specifier.startsWith('./')) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(specifier, context);
    },
  });
  const loop: typeof import('../src/loop.ts') = await import(url.href).finally(() => hooks.deregister());
  time = 0;
  trace.length = 0;
  environment.exit.fill(0);
  environment.onTimers = () => { trace.push('timer'); return 0; };
  onPoll = nothing;
  onBeforeExit = nothing;
  return loop;
}

for (const [work, other, expected] of [
  [0, '', ['yield', 'sleep 100']],
  [40, '', ['yield', 'sleep 60']],
  [100, '', ['yield', 'timer']],
  [150, '', ['yield', 'timer']],
  [150, 'binding timer', ['yield', 'binding']],
  [40, '35 ms processing replies', ['yield', 'sleep 25']],
  [40, 'a callback ready', ['ready']],
  [40, 'a callback arriving', ['yield', 'arriving']],
] as const) {
  test(`poll after ${work} ms of work with ${other || 'a timer'}`, async () => {
    const loop = await freshLoop();
    onPoll = () => {
      if (other === '35 ms processing replies') time += 35;
      if (other === 'a callback arriving') loop.inThisRound(() => trace.push('arriving'));
    };
    environment.onTimers = (start) => {
      // The first callback takes time. A second deadline is 100 ms from its start.
      environment.onTimers = () => { trace.push('timer'); return 0; };
      if (other === 'binding timer') loop.callAfter(100, () => trace.push('binding'));
      if (other === 'a callback ready') loop.whenReady(() => trace.push('ready'));
      time += work;
      return start + (other === 'binding timer' ? 200 : 100);
    };
    loop.run(() => {
      loop.scheduleTimer(1);
      time = 1;
      loop.updateTime();
    });
    // Stop at the first callback or sleep, with a bound in case no progress is made.
    for (let i = 0; i < 8 && !trace.some(event => event !== 'yield'); i++) step();
    assert.deepEqual(trace, expected);
  });
}

const finish = ['beforeExit', 'yield', 'exit', 'exit 0'];
function runToSleepOrExit(): string[] {
  for (let i = 0; i < 24 && !trace.some(event => /^(sleep|exit) /.test(event)); i++) step();
  return trace;
}

for (const pending of ['no timer', 'an unreferenced timer due later', 'an unreferenced timer due now', 'a binding timer']) {
  test('the last request ends during poll with ' + pending, async () => {
    const loop = await freshLoop();
    onPoll = () => {
      trace.push('reply');
      loop.endRequest();
      if (pending === 'an unreferenced timer due now') time = 100;
      onPoll = nothing;
    };
    loop.run(() => {
      loop.beginRequest();
      if (pending === 'a binding timer') loop.callAfter(100, () => trace.push('binding'));
      else if (pending !== 'no timer') loop.scheduleTimer(100); // Unreferenced until refTimer(true).
    });
    assert.deepEqual(runToSleepOrExit(), ['yield', 'reply', ...finish]);
  });
}

test('the last reply adds work in this round and the next', async () => {
  const loop = await freshLoop();
  onPoll = () => {
    loop.endRequest();
    loop.inThisRound(() => trace.push('reply'));
    loop.whenReady(() => trace.push('next'));
    loop.doSoon(() => trace.push('soon'));
    loop.whenClosed(() => trace.push('closed'));
    onPoll = nothing;
  };
  loop.run(loop.beginRequest);
  assert.deepEqual(runToSleepOrExit(), ['yield', 'reply', 'soon', 'closed', 'next', 'yield', ...finish]);
});

test('beforeExit can restart the loop when the last request ends in poll', async () => {
  const loop = await freshLoop();
  onPoll = () => {
    loop.endRequest();
    onPoll = nothing;
  };
  onBeforeExit = () => {
    loop.whenReady(() => trace.push('resumed'));
    onBeforeExit = nothing;
  };
  loop.run(loop.beginRequest);
  assert.deepEqual(runToSleepOrExit(), ['yield', 'beforeExit', 'yield', 'resumed', 'yield', ...finish]);
});

for (const keepTimer of [false, true]) {
  test('poll cancels a due binding timer before ' + (keepTimer ? 'sleep' : 'exit'), async () => {
    const loop = await freshLoop();
    environment.onTimers = start => {
      trace.push('timer');
      return keepTimer ? start + 100 : 0;
    };
    loop.run(() => {
      loop.beginRequest();
      loop.scheduleTimer(1);
      // Node's timer goes first. The binding timer is still due as polling starts.
      const cancel = loop.callAfter(1, () => trace.push('binding'));
      time = 1;
      loop.updateTime();
      onPoll = () => {
        trace.push('reply');
        cancel();
        loop.endRequest();
        onPoll = nothing;
      };
    });
    assert.deepEqual(runToSleepOrExit(), ['timer', 'reply', 'yield', ...(keepTimer ? ['sleep 100'] : finish)]);
  });
}
