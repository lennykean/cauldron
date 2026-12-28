// `fs.watch` and `fs.watchFile`, with what happens to files. Prints the same with every Node 24.
const fs = require('fs'), path = require('path'), os = require('os'), { execFileSync, spawnSync } = require('child_process'), { once } = require('events');
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watches-')), at = (...parts) => path.join(folder, ...parts), log = (...args) => console.log(...args);
const pause = (time = 80) => new Promise((done) => setTimeout(done, time));
/** Everything that is told until nothing more comes, and the same thing only once in a row. */
async function during(watcher, act) {
  const seen = [];
  const listener = (what, name) => { const line = `${what} ${Buffer.isBuffer(name) ? `<${name}>` : name}`; if (seen.at(-1) !== line) seen.push(line); };
  watcher.on('change', listener); await act(); await pause(); watcher.off('change', listener);
  return seen.join(', ');
}
(async () => {
  fs.writeFileSync(at('one.txt'), '1'); fs.mkdirSync(at('sub'));
  const watcher = fs.watch(folder);
  log('new', await during(watcher, () => fs.writeFileSync(at('two ü.txt'), 'x')));
  log('write', await during(watcher, () => fs.appendFileSync(at('one.txt'), 'x')));
  log('mode', await during(watcher, () => fs.chmodSync(at('one.txt'), 0o600)));
  log('name', await during(watcher, () => fs.renameSync(at('one.txt'), at('three.txt'))));
  log('delete', await during(watcher, () => fs.unlinkSync(at('three.txt'))));
  log('folder', await during(watcher, () => { fs.mkdirSync(at('deep')); fs.rmdirSync(at('deep')); }));
  log('below', JSON.stringify(await during(watcher, () => fs.writeFileSync(at('sub', 'below.txt'), 'x'))));
  log('another program', await during(watcher, () => execFileSync('sh', ['-c', 'echo hello > "$0"', at('shell.txt')])));
  log('many', (await during(watcher, () => { for (let i = 0; i < 300; i++) fs.writeFileSync(at(`many-${i}`), ''); })).split(', ').filter((line) => line.startsWith('rename')).length);
  const closed = once(watcher, 'close'); watcher.close(); watcher.close(); await closed;
  log('closed', JSON.stringify(await during(watcher, () => fs.writeFileSync(at('after.txt'), ''))));

  const file = fs.watch(at('after.txt'), { encoding: 'buffer' }), second = fs.watch(at('after.txt'));
  log('one file', await during(file, () => fs.writeFileSync(at('after.txt'), 'abc')));
  second.close(); log('the other goes on', await during(file, () => fs.appendFileSync(at('after.txt'), 'd')));
  log('one file is deleted', await during(file, () => fs.unlinkSync(at('after.txt')))); file.close();
  for (const name of ['nothing', 'two ü.txt/x']) try { fs.watch(at(name)); } catch ({ code, syscall, errno, message }) { log(code, syscall, errno, message.replace(folder, '.')); }

  const deep = fs.watch(folder, { recursive: true });
  log('recursive', await during(deep, async () => { fs.mkdirSync(at('sub', 'new')); await pause(); fs.writeFileSync(at('sub', 'new', 'file'), 'x'); }));
  deep.close();
  const control = new AbortController(), events = new Set();
  setTimeout(() => fs.writeFileSync(at('promised'), ''), 30); setTimeout(() => control.abort(), 150);
  try { for await (const { eventType, filename } of fs.promises.watch(folder, { signal: control.signal })) events.add(`${eventType} ${filename}`); } catch ({ name }) { log('promises', [...events].join(', '), name); }

  const target = at('state.txt'), states = [];
  fs.watchFile(target, { interval: 25 }, (now, last) => states.push(`${last.size}>${now.size}`));
  for (const act of [() => fs.writeFileSync(target, 'abc'), () => fs.appendFileSync(target, 'def'), () => fs.utimesSync(target, 1, 2), () => fs.unlinkSync(target)]) { await pause(150); act(); }
  await pause(150); fs.unwatchFile(target); fs.writeFileSync(target, 'x'); await pause(); log('watchFile', states.join(' '));
  const [now, last] = await new Promise((done) => { fs.watchFile(target, { interval: 20, bigint: true }, (...both) => done(both)); setTimeout(() => fs.appendFileSync(target, 'yz'), 80); });
  log('bigint', now.size, last.size, now.mtimeNs > last.mtimeNs); fs.unwatchFile(target);

  // What does not count keeps nobody alive, and what counts does.
  const child = (code) => { const { status, signal } = spawnSync(process.execPath, ['-e', code], { timeout: 1500 }); return `${status} ${signal}`; };
  log('alive', ...['fs.watch(".")', 'fs.watch(".", { persistent: false })', 'fs.watch(".").unref()', 'fs.watchFile("/x", { persistent: false }, () => {})', 'fs.watch(".").close()'].map(child));
  fs.rmSync(folder, { recursive: true });
})();
