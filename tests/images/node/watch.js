// Waits for changes to files, as tools do that reload a program.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
const file = path.join(folder, 'file');
fs.writeFileSync(file, 'before');

const next = (watcher) => new Promise((resolve) => watcher.once('change', (event, name) => resolve([event, name])));

async function main() {
  const watcher = fs.watch(folder);
  let change = next(watcher);
  fs.writeFileSync(path.join(folder, 'new'), '');
  console.log(await change);
  watcher.close();

  const other = fs.watch(file);
  change = next(other);
  fs.appendFileSync(file, 'after');
  console.log(await change);
  other.close();

  const controller = new AbortController();
  const seen = new Set();
  setTimeout(() => fs.renameSync(file, path.join(folder, 'renamed')), 50);
  try {
    for await (const { eventType, filename } of fs.promises.watch(folder, { signal: controller.signal })) {
      seen.add(`${eventType} ${filename}`);
      if (seen.size === 2) controller.abort();
    }
  } catch (error) {
    console.log(error.name, [...seen]);
  }

  await new Promise((resolve) => {
    fs.watchFile(path.join(folder, 'renamed'), { interval: 20 }, (now, before) => {
      console.log('size', before.size, now.size);
      fs.unwatchFile(path.join(folder, 'renamed'));
      resolve();
    });
    setTimeout(() => fs.writeFileSync(path.join(folder, 'renamed'), 'x'), 100);
  });
}

main();
