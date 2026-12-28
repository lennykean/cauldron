// What `fs` says to numbers of open files and to modes that are none, and to folders that cannot be made. Prints the same with every Node 24.
const fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const root = fs.mkdtempSync('/tmp/files-'), file = path.join(root, 'file');
const say = (name, value) => console.log(`${name}: ${value}`);
const outcome = (act) => { try { return JSON.stringify(act()) ?? 'nothing'; } catch ({ name, code, message }) { return [name, code, message.replaceAll(root, '')].join(' | '); } };
const nothing = () => {};

const { constants, signals = constants.signals } = require('os');
say('constants with a prototype', Object.entries({ fs: fs.constants, os: constants, signals, crypto: require('crypto').constants, zlib: require('zlib').constants }).filter(([, one]) => Object.getPrototypeOf(one)).map(([name]) => name));
fs.writeFileSync(file, 'text');
const withNumber = {
  close: [fs.closeSync, fs.close], fstat: [fs.fstatSync, fs.fstat], fsync: [fs.fsyncSync, fs.fsync], fdatasync: [fs.fdatasyncSync, fs.fdatasync],
  ftruncate: [fs.ftruncateSync, (fd, done) => fs.ftruncate(fd, 0, done)], fchmod: [(fd) => fs.fchmodSync(fd, 0o600), (fd, done) => fs.fchmod(fd, 0o600, done)],
  fchown: [(fd) => fs.fchownSync(fd, 0, 0), (fd, done) => fs.fchown(fd, 0, 0, done)], futimes: [(fd) => fs.futimesSync(fd, 1, 1), (fd, done) => fs.futimes(fd, 1, 1, done)],
  read: [(fd) => fs.readSync(fd, Buffer.alloc(1)), (fd, done) => fs.read(fd, Buffer.alloc(1), done)],
  write: [(fd) => fs.writeSync(fd, 'x'), (fd, done) => fs.write(fd, 'x', done)],
};
for (const [name, ways] of Object.entries(withNumber)) for (const fd of ['3', null, undefined, -1, 1.5, NaN, Infinity, 2 ** 31, {}]) {
  say(`${name} of ${String(fd)}`, ways.map((act) => outcome(() => void act(fd, nothing))).join(' and '));
}
for (const mode of [0, 7, 8, -1, NaN, 'r', null]) {
  say(`access with ${mode}`, outcome(() => void fs.access(file, mode, nothing)));
  say(`copy with ${mode}`, outcome(() => void fs.copyFile(file, path.join(root, `copy-${mode}`), mode, nothing)));
}

(async () => {
  const { promisify } = require('util');
  const result = async (act) => {
    try { await act(); return 'ok'; } catch ({ name, code }) { return `${name} ${code}`; }
  };
  for (const [api, access, copy] of [
    ['sync', fs.accessSync, fs.copyFileSync],
    ['callback', promisify(fs.access), promisify(fs.copyFile)],
    ['promise', fs.promises.access, fs.promises.copyFile],
  ]) {
    for (const mode of [1.5, -0.5, 8, -1, NaN, Infinity, 'r', 2 ** 32, 2 ** 32 + 1, -(2 ** 32), 1 - 2 ** 32]) {
      const dest = path.join(root, `existing-${api}-${mode}`);
      fs.writeFileSync(dest, Buffer.from([0xfe, 0, 0xfd]));
      const read = await result(() => access(file, mode));
      const copied = await result(() => copy(file, dest, mode));
      say(`${api} mode ${mode}`, `access ${read}, copy ${copied}, bytes ${fs.readFileSync(dest, 'hex')}`);
    }
  }

  const all = (folder) => fs.promises.mkdir(folder, { recursive: true }).then((first) => `made ${first}`, ({ code, syscall }) => `${code} ${syscall}`);
  say('in a folder that takes none', [outcome(() => fs.mkdirSync('/proc/none/inside', { recursive: true })), await all('/proc/none')].join(' and '));
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  process.chdir(gone);
  fs.rmdirSync(gone);
  say('in a folder that is gone', [outcome(() => fs.mkdirSync('a/b', { recursive: true })), await all('a')].join(' and '));
  process.chdir('/');
  say('to nowhere', outcome(() => process.chdir('/no/such/folder')));
  say('several', (await all(path.join(root, 'one/two/three'))).replace(root, ''));
  say('again', await all(path.join(root, 'one/two/three')));

  // Names that are no text.
  const strange = Buffer.concat([Buffer.from(path.join(root, 'strange')), Buffer.from([47, 0xff, 0xfe])]);
  fs.mkdirSync(path.join(root, 'strange'));
  fs.mkdirSync(strange);
  fs.writeFileSync(Buffer.concat([strange, Buffer.from([47, 0xfd])]), '');
  fs.symlinkSync(Buffer.from([0xfc]), path.join(root, 'strange/link'));
  say('a link that is no text', fs.readlinkSync(path.join(root, 'strange/link'), 'buffer').toString('hex'));
  say('a path that is no text', fs.realpathSync.native(strange, 'buffer').toString('hex').slice(-4));
  say('gone with all in it', outcome(() => fs.rmSync(path.join(root, 'strange'), { recursive: true })));

  const { stdout, stderr } = spawnSync('sh', ['-c', `ulimit -f 1 && exec "${process.execPath}" -e 'try { fs.writeFileSync("${root}/large", "x".repeat(65536)) } catch ({ code }) { console.log(code) }'`]);
  say('larger than a file may be', `${stdout}${stderr}`.trim());
})();
