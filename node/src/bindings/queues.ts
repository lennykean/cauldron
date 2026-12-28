// `internalBinding` of `timers`, `task_queue`, `async_wrap` and `async_context_frame`.

import { clearContexts, emitDestroy, popContext, pushContext } from '../async.ts';
import { description, environment } from '../environment.ts';
import { doSoon, refTimer, runMicrotasks, scheduleTimer, updateTime, wakeUp } from '../loop.ts';
import { queueMicrotask } from '../natives.ts';
import { setFrame } from '../waiting.ts';

export const makeTimers = () => ({
  setupTimers(processImmediate: () => void, processTimers: (now: number) => number) {
    environment.onImmediate = processImmediate;
    environment.onTimers = processTimers;
  },
  getLibuvNow: updateTime,
  scheduleTimer,
  toggleTimerRef: refTimer,
  // The loop looks at the number of immediates by itself.
  toggleImmediateRef: wakeUp,
  immediateInfo: environment.immediates,
  timeoutInfo: environment.timeouts,
});

export const makeTaskQueue = () => ({
  enqueueMicrotask: queueMicrotask,
  setTickCallback(callback: () => void) {
    environment.onTick = callback;
  },
  runMicrotasks,
  tickInfo: environment.tick,
  promiseRejectEvents: description.promiseRejectEvents,
  setPromiseRejectCallback(callback: (type: number, promise: Promise<unknown>, reason: unknown) => void) {
    environment.onRejection = callback;
  },
});

/** Objects of the program whose end somebody wants to hear of. */
const forgotten = new FinalizationRegistry<{ asyncId: number; properties: { destroyed?: boolean } | undefined }>(
  ({ asyncId, properties }) => {
    if (!properties?.destroyed) emitDestroy(asyncId, doSoon);
  },
);

let promiseHooks: unknown[] = [];

export const makeAsyncWrap = () => ({
  setupHooks(hooks: typeof environment.onAsync) {
    environment.onAsync = hooks;
  },
  setCallbackTrampoline() {},
  pushAsyncContext: (asyncId: number, triggerId: number, resource?: unknown) => pushContext(asyncId, triggerId, resource),
  popAsyncContext: popContext,
  executionAsyncResource: (index: number) => environment.resources[index],
  clearAsyncIdStack: clearContexts,
  queueDestroyAsyncId: (id: number) => emitDestroy(id, doSoon),
  // The engine of the browser does not tell what happens to promises.
  setPromiseHooks(...hooks: unknown[]) {
    promiseHooks = hooks;
  },
  getPromiseHooks: () => promiseHooks,
  registerDestroyHook(object: object, asyncId: number, properties?: { destroyed?: boolean }) {
    forgotten.register(object, { asyncId, properties });
  },
  async_hook_fields: environment.hooks,
  async_id_fields: environment.ids,
  execution_async_resources: environment.resources,
  async_ids_stack: environment.idStack,
  constants: description.asyncWrap.constants,
  Providers: description.asyncWrap.Providers,
});

export const makeAsyncContextFrame = () => ({
  getContinuationPreservedEmbedderData: () => environment.contextFrame,
  setContinuationPreservedEmbedderData: setFrame,
});

