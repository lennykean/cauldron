// `events`. These modules are CommonJS, because code for Node takes the module itself for the class.

const EventEmitter = require('events-of-npm');

const errorMonitor = Symbol('events.errorMonitor');
const { emit } = EventEmitter.prototype;
EventEmitter.prototype.emit = function (name, ...args) {
  if (name === 'error' && this._events?.[errorMonitor]) emit.call(this, errorMonitor, ...args);
  return emit.call(this, name, ...args);
};

/** An asynchronous iterator of the arguments of each event. */
function on(emitter, name, { signal, close = [] } = {}) {
  const waiting = [];
  const readers = [];
  let failure;
  let isOver = false;
  const add = (...args) => (readers.length ? readers.shift().resolve({ value: args, done: false }) : waiting.push(args));
  const fail = (error) => (readers.length ? readers.shift().reject(error) : (failure = error));
  const finish = async () => {
    isOver = true;
    emitter.off(name, add);
    emitter.off('error', fail);
    for (const { resolve } of readers.splice(0)) resolve({ value: undefined, done: true });
    return { value: undefined, done: true };
  };
  emitter.on(name, add);
  if (name !== 'error') emitter.on('error', fail);
  for (const event of close) emitter.once(event, finish);
  signal?.addEventListener('abort', () => fail(signal.reason), { once: true });
  return {
    async next() {
      if (waiting.length) return { value: waiting.shift(), done: false };
      if (failure) {
        const error = failure;
        failure = undefined;
        throw error;
      }
      if (isOver) return { value: undefined, done: true };
      return new Promise((resolve, reject) => readers.push({ resolve, reject }));
    },
    return: finish,
    throw: finish,
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

function addAbortListener(signal, listener) {
  if (signal.aborted) queueMicrotask(() => listener());
  else signal.addEventListener('abort', listener, { once: true });
  return { [Symbol.dispose]: () => signal.removeEventListener('abort', listener) };
}

module.exports = Object.assign(EventEmitter, {
  EventEmitter,
  errorMonitor,
  captureRejectionSymbol: Symbol.for('nodejs.rejection'),
  on,
  addAbortListener,
  getEventListeners: (emitter, name) => emitter.listeners?.(name) ?? [],
  setMaxListeners: (count, ...emitters) => {
    for (const emitter of emitters) emitter.setMaxListeners?.(count);
  },
});
