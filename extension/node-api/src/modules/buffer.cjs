// `buffer`

const buffer = require('buffer-of-npm');

function isUtf8(data) {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  ...buffer,
  Blob: globalThis.Blob,
  File: globalThis.File,
  atob: globalThis.atob.bind(globalThis),
  btoa: globalThis.btoa.bind(globalThis),
  isUtf8,
  isAscii: (data) => data.every((byte) => byte < 128),
};
