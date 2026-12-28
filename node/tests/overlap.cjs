// Many requests for files at once: each gets its own answer, and what a program can rely on stays in order.
const fs = require('fs'), path = require('path'), { AsyncLocalStorage } = require('async_hooks'), { execFile, execFileSync } = require('child_process');
const { promises } = fs, root = fs.mkdtempSync('/tmp/overlap-'), at = (name) => path.join(root, name);
/** What the real Node leaves to chance, because its threads do these at any time. */
const isOurs = process.execPath.startsWith('/opt/cauldron/');
const say = (name, value) => console.log(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
const failure = ({ code, message, syscall, path }) => [code, syscall, path, message].join(' | ').replaceAll(root, '');
const numbers = Array.from({ length: 300 }, (_, index) => index);

async function manyAtOnce() {
  fs.mkdirSync(at('many'));
  execFileSync('sh', ['-c', 'cd $0; i=0; while [ $i -lt 300 ]; do echo "number $i" > $i; i=$((i+1)); done; ln -s 7 link; mkdir inside; echo x > inside/one', at('many')]);
  const sizes = await Promise.all(numbers.map(async (index) => (await promises.lstat(at(`many/${index}`))).size));
  say('sizes', sizes.join());
  const texts = await Promise.all(numbers.map((index) => promises.readFile(at(`many/${index}`), 'utf8')));
  say('texts are their own', texts.every((text, index) => text === `number ${index}\n`));
  const mixed = await Promise.all(numbers.map((index) => (index % 3 ? promises.stat(at(`many/${index}`)).then(({ size }) => size) : promises.stat(at(`none/${index}`)).catch(failure))));
  say('mixed', mixed.slice(0, 9));
  say('names', (await promises.readdir(at('many'))).length);
  say('kinds', (await promises.readdir(at('many'), { withFileTypes: true })).filter((entry) => !entry.isFile()).map((entry) => `${entry.name} ${entry.isDirectory()} ${entry.isSymbolicLink()}`));
  say('below', (await promises.readdir(at('many'), { recursive: true })).filter((name) => name.includes('/')));
  say('link', [await promises.readlink(at('many/link')), path.basename(await promises.realpath(at('many/link')))]);
  say('access', await Promise.all(['many/1', 'none'].map((name) => promises.access(at(name)).then(() => 'yes', failure))));
  const seen = [];
  for await (const { name } of await promises.opendir(at('many'))) seen.push(name);
  say('one after the other', seen.length);
}

async function oneFile() {
  const file = at('one');
  await promises.writeFile(file, 'abcdefghij');
  say('after its end', await promises.readFile(file, 'utf8'));
  const handle = await promises.open(file, 'r+');
  // Each goes on where the one before has ended, and the end comes last.
  const parts = [3, 3, 3, 3].map((length) => handle.read(Buffer.alloc(length), 0, length));
  const isClosed = handle.close();
  const texts = (await Promise.all(parts)).map(({ bytesRead, buffer }) => buffer.toString('utf8', 0, bytesRead));
  say('parts', isOurs ? texts : texts.sort());
  await isClosed;
  say('closed', await handle.read(Buffer.alloc(1), 0, 1).catch(({ code }) => code));
  await promises.appendFile(file, 'k');
  await promises.truncate(file, 5);
  say('changed', await promises.readFile(file, 'utf8'));
  const [first, second] = [Promise.all(numbers.map(() => promises.stat(file))), fs.readFileSync(file, 'utf8')];
  say('one that waits in between', [second, (await first).every(({ size }) => size === 5)]);
}

async function streams() {
  const content = Buffer.alloc(3_000_000, 'some text '), [from, to] = [at('content'), at('copy')];
  await promises.writeFile(from, content);
  await require('stream/promises').pipeline(fs.createReadStream(from), fs.createWriteStream(to));
  say('copy', (await promises.readFile(to)).equals(content));
  const whole = Buffer.alloc(3_000_000), handle = await promises.open(from);
  say('in one piece', [(await handle.read(whole, 0, whole.length, 0)).bytesRead, whole.equals(content)]);
  // Each answer comes in several pieces, and nothing but the last one wakes the program.
  let sum = 0;
  for (let index = 0; index < 300; index++) sum += (await handle.read(whole, 0, 65_536, index)).bytesRead;
  say('one large one after the other', sum);
  await handle.close();
  const part = [];
  for await (const chunk of fs.createReadStream(from, { start: 1_000_000, end: 1_000_009 })) part.push(chunk);
  say('part', Buffer.concat(part).toString());
}

/** What they have read must not get mixed up with what others read at the same time. */
async function inBetween() {
  const [mine, other] = ['mine', 'another one'].map((name) => (fs.mkdirSync(at(name)), fs.writeFileSync(at(`${name}/${name}.txt`), name), fs.symlinkSync(`${name}.txt`, at(`${name}/link`)), at(name)));
  const file = (folder) => path.join(folder, `${path.basename(folder)}.txt`), link = (folder) => path.join(folder, 'link');
  const both = [
    ['stat', (folder) => [file(folder)], ({ size, ino }) => [size, ino]], ['lstat', (folder) => [link(folder)], ({ size, ino }) => [size, ino]],
    ['readdir', (folder) => [folder]], ['readlink', (folder) => [link(folder)]], ['realpath', (folder) => [link(folder)]],
    ['readFile', (folder) => [file(folder), 'utf8']], ['access', (folder) => [`${file(folder)}-none`]],
  ];
  for (const [name, args, part = (value) => value] of both) {
    const sync = (folder) => { try { return JSON.stringify(part(fs[`${name}Sync`](...args(folder)))); } catch (error) { return failure(error); } };
    const later = promises[name](...args(mine)).then((value) => JSON.stringify(part(value)), failure);
    const [their, wanted] = [sync(other), sync(mine)];
    say(name, [await later === wanted, their !== wanted]);
  }
}

/** Whoever has many folders does not need as many open files. */
async function fewOpenFiles() {
  const script = at('few.cjs');
  fs.writeFileSync(script, `const fs = require('fs'), open = () => fs.readdirSync('/proc/self/fd').length, before = open();
    const many = Array.from({ length: 5000 });
    Promise.all([...many.map(() => fs.promises.readdir('/etc')), ...many.map(() => new Promise((done, fail) => fs.realpath.native('/etc/../etc', (error, path) => error ? fail(error) : done(path))))])
      .then((all) => console.log(all.length, all[0].length === all[4999].length, all[9999], open() <= before), (error) => console.log(error.code));`);
  say('few open files', await new Promise((done) => execFile('sh', ['-c', 'ulimit -n 400; exec "$0" "$1"', process.execPath, script], (error, out, err) => done((out + err).trim()))));
  fs.mkdirSync(at('large'));
  // More names than one answer has room for.
  execFileSync('sh', ['-c', 'cd $0; i=0; while [ $i -lt 1500 ]; do : > a-rather-long-name-for-a-file-in-a-large-folder-$i; i=$((i+1)); done', at('large')]);
  say('a large folder', [(await promises.readdir(at('large'))).length, fs.readdirSync(at('large')).length]);
}

async function numbersAgain() {
  const [first, second] = [at('first'), at('second')], target = new Uint8Array(4);
  fs.writeFileSync(first, 'first'); fs.writeFileSync(second, 'other');
  const fd = fs.openSync(first), buffer = Buffer.alloc(5);
  const read = new Promise((done) => fs.read(fd, buffer, 0, 5, 0, (error) => done(error?.code ?? buffer.toString())));
  if (isOurs) fs.closeSync(fd);
  const again = isOurs ? fs.openSync(second) : fd;
  say('the same number again', [await read, again === fd]);
  fs.closeSync(again);
  const handle = await promises.open(first);
  const taken = handle.read(target, 0, 4, 0);
  if (isOurs) structuredClone(target.buffer, { transfer: [target.buffer] });
  say('memory that somebody else has now', (await taken).bytesRead);
  await handle.close();
}

/** The door takes only so much at once. */
async function large() {
  const long = `/${'a/'.repeat(2046)}a`;
  const all = Array.from({ length: 400 }, () => promises.stat(long).catch(({ code }) => code));
  const env = Object.fromEntries(Array.from({ length: 14 }, (_, index) => [`LARGE_${index}`, 'x'.repeat(120_000)]));
  say('large ones', [execFileSync('sh', ['-c', 'echo ${#LARGE_3}'], { env: { ...process.env, ...env } }).toString().trim(), new Set(await Promise.all(all)).size]);
  say('too long', await promises.stat('a'.repeat(5000)).catch(({ code }) => code));
}

/** A pipe that says nothing for a while must not hold up the others. */
async function slow() {
  const pipe = at('pipe');
  execFileSync('mkfifo', [pipe]);
  const handle = await promises.open(pipe, 'r+'), events = [];
  const read = handle.read(Buffer.alloc(5), 0, 5).then(({ buffer }) => events.push(buffer.toString()));
  await promises.stat(root).then(() => events.push('another'));
  await new Promise((done) => setTimeout(done, 50)).then(() => events.push('time'));
  execFile('sh', ['-c', 'printf hello > $0', pipe]);
  await read;
  await handle.close();
  say('slow', events);
  execFile('sh', ['-c', 'sleep 0.2; printf bye > $0', pipe]);
  say('a whole pipe', await promises.readFile(pipe, 'utf8'));
}

/** Somebody waits for a pipe and closes it, and a file gets the number. What the file has is not for that read. */
async function numberOfAPipe() {
  const pipe = at('silent'), file = at('whole');
  execFileSync('mkfifo', [pipe]);
  fs.writeFileSync(file, 'this is all of the file');
  const ways = { read: fs.read, readv: (fd, buffer, _from, _length, position, done) => fs.readv(fd, [buffer], position, done) };
  for (const [name, read] of Object.entries(ways)) for (const wait of [0, 100]) {
    const other = fs.openSync(pipe, 'r+'), fd = fs.openSync(pipe, 'r+'), buffer = Buffer.alloc(4);
    const text = new Promise((done) => read(fd, buffer, 0, 4, null, (error, count) => done(error?.code ?? buffer.toString('utf8', 0, count))));
    // If the number is closed at once, chance decides in the real Node what this reads.
    if (wait || !isOurs) await new Promise((done) => setTimeout(done, 100));
    fs.closeSync(fd);
    const next = fs.openSync(file);
    await new Promise((done) => setTimeout(done, 50));
    fs.writeSync(other, 'pipe');
    say(`${name} of a pipe, closed after ${wait}`, [next === fd, await text, fs.readFileSync(next, 'utf8')]);
    fs.closeSync(next); fs.closeSync(other);
  }
}

async function context() {
  const store = new AsyncLocalStorage();
  const found = await Promise.all(numbers.slice(0, 5).map((index) => store.run(index, async () => {
    await promises.stat(root);
    const inside = await new Promise((done) => fs.lstat(root, () => done(store.getStore())));
    return [store.getStore(), inside];
  })));
  say('context', found);
}

(async () => {
  for (const act of [manyAtOnce, inBetween, fewOpenFiles, oneFile, numbersAgain, streams, large, slow, numberOfAPipe, context]) await act();
  // Nothing keeps the process alive but these, and then it ends without them.
  let count = 0;
  for (const _ of numbers) fs.stat('/', () => { if (++count === 300) { say('all', count); numbers.map(() => fs.stat('/', () => {})); process.exit(3); } });
})();
