// `process` as a module is the same object as the global one.

module.exports = require('./process.ts').process;
module.exports.default = module.exports;
