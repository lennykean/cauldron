// `util`

const util = require('util-of-npm');

function isDeepStrictEqual(one, other) {
  if (Object.is(one, other)) return true;
  if (typeof one !== 'object' || typeof other !== 'object' || !one || !other) return false;
  if (Object.getPrototypeOf(one) !== Object.getPrototypeOf(other)) return false;
  if (one instanceof Date || one instanceof RegExp) return String(one) === String(other);
  if (one instanceof Map || one instanceof Set) return isDeepStrictEqual([...one], [...other]);
  const keys = Reflect.ownKeys(one);
  return keys.length === Reflect.ownKeys(other).length && keys.every((key) => Object.hasOwn(other, key) && isDeepStrictEqual(one[key], other[key]));
}

/** The one from npm does not find the versions with promises that Node's own modules have. */
const custom = Symbol.for('nodejs.util.promisify.custom');
function promisify(run) {
  if (run[custom]) return run[custom];
  return function (...args) {
    return new Promise((resolve, reject) => run.call(this, ...args, (error, value) => (error ? reject(error) : resolve(value))));
  };
}
promisify.custom = custom;

module.exports = {
  ...util,
  isDeepStrictEqual,
  promisify,
  TextDecoder,
  TextEncoder,
  types: { ...util.types, isProxy: () => false },
  // Colors and other controls of a terminal.
  stripVTControlCharacters: (text) => text.replace(/\x1b(?:\[[\d;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, ''),
  styleText: (_format, text) => text,
  aborted: (signal) => new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true })),
};
