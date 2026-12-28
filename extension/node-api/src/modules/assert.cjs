// `assert`

const { isDeepStrictEqual } = require('./util.cjs');

class AssertionError extends Error {
  constructor({ message, actual, expected, operator }) {
    super(message ?? 'Assertion failed');
    Object.assign(this, { name: 'AssertionError', code: 'ERR_ASSERTION', actual, expected, operator });
  }
}

const check = (isRight, message, actual, expected) => {
  if (isRight) return;
  throw message instanceof Error ? message : new AssertionError({ message, actual, expected });
};
const ok = (value, message) => check(value, message, value, true);

module.exports = Object.assign((value, message) => ok(value, message), {
  AssertionError,
  ok,
  equal: (one, other, message) => check(one == other, message, one, other),
  notEqual: (one, other, message) => check(one != other, message, one, other),
  strictEqual: (one, other, message) => check(Object.is(one, other), message, one, other),
  notStrictEqual: (one, other, message) => check(!Object.is(one, other), message, one, other),
  deepEqual: (one, other, message) => check(isDeepStrictEqual(one, other), message, one, other),
  deepStrictEqual: (one, other, message) => check(isDeepStrictEqual(one, other), message, one, other),
  fail: (message) => check(false, message ?? 'Failed'),
});
module.exports.strict = module.exports;
