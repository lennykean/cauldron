// Files: synchronous, with promises, and with streams.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'files-')));
fs.writeFileSync('text', 'one\ntwo\n');
fs.appendFileSync('text', 'three äöü\n');
console.log(fs.readFileSync('text', 'utf8').split('\n'), fs.statSync('text').size);
fs.mkdirSync('a/b/c', { recursive: true });
fs.renameSync('text', 'a/b/text');
fs.symlinkSync('b/text', 'a/link');
console.log(fs.readdirSync('a', { recursive: true }).sort(), fs.readlinkSync('a/link'), fs.lstatSync('a/link').isSymbolicLink());
fs.chmodSync('a/b/text', 0o640);
fs.utimesSync('a/b/text', 1, new Date('2024-02-29T12:00:00.500Z'));
console.log((fs.statSync('a/b/text').mode & 0o777).toString(8), fs.statSync('a/link').mtime.toISOString());
const fd = fs.openSync('a/b/text', 'r+');
fs.writeSync(fd, 'ONE', 0);
const buffer = Buffer.alloc(7);
console.log(fs.readSync(fd, buffer, 0, 7, 0), buffer.toString());
fs.ftruncateSync(fd, 3);
fs.closeSync(fd);
console.log(fs.readFileSync('a/link', 'utf8'));
fs.cpSync('a', 'copy', { recursive: true });
fs.rmSync('a', { recursive: true });
console.log(fs.existsSync('a'), fs.readdirSync('copy'));
for (const action of [() => fs.readFileSync('missing'), () => fs.mkdirSync('copy'), () => fs.rmdirSync('copy'), () => fs.readdirSync('/etc/passwd')]) {
  try {
    action();
  } catch (error) {
    console.log(error.code, error.syscall, error.message.split(',')[0]);
  }
}

async function main() {
  const promises = fs.promises;
  await Promise.all(Array.from({ length: 50 }, (_, i) => promises.writeFile(`file-${i}`, String(i))));
  const contents = await Promise.all(Array.from({ length: 50 }, (_, i) => promises.readFile(`file-${i}`, 'utf8')));
  console.log(contents.map(Number).reduce((a, b) => a + b));
  await using handle = await promises.open('file-7', 'a+');
  await handle.write(' and more');
  console.log(await promises.readFile('file-7', 'utf8'), (await handle.stat()).size, await handle.readFile('utf8'));
  await promises.access('missing').catch((error) => console.log(error.code));

  // 8 MB through compression and back.
  const data = Buffer.from(Array.from({ length: 1 << 20 }, (_, i) => `${i % 1000}\n`).join(''));
  await promises.writeFile('data', data);
  await pipeline(fs.createReadStream('data'), zlib.createGzip(), fs.createWriteStream('data.gz'));
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, _, done) {
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline(fs.createReadStream('data.gz'), zlib.createGunzip(), counter, hash);
  console.log(bytes === data.length, hash.digest('hex') === crypto.hash('sha256', data));

  let lines = 0;
  for await (const line of require('node:readline').createInterface({ input: fs.createReadStream('data', { end: 9999 }) })) lines += line.length > 0;
  console.log(lines);
}

main();
