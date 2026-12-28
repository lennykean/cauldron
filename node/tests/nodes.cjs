// Starts itself again in all the ways that extensions do: `process.execPath` as an ordinary program. Prints the same
// with every Node 24.
const { spawn, spawnSync, execFileSync, execFile, fork, exec } = require('child_process');
const { once } = require('events'), path = require('path'), fs = require('fs'), os = require('os');
const log = (...args) => console.log(...args), node = process.execPath;
const [, , role] = process.argv;
const show = ({ status, signal, stdout, stderr }) => `${status} ${signal} ${JSON.stringify(String(stdout))} ${JSON.stringify(String(stderr))}`;

if (role === 'server') {
  // A language server on its standard input and output.
  let rest = Buffer.alloc(0);
  process.stdin.on('data', (data) => { rest = Buffer.concat([rest, data]); for (let end; (end = rest.indexOf('\n')) >= 0; rest = rest.subarray(end + 1)) process.stdout.write(`${rest.toString('utf8', 0, end).toUpperCase()}\n`); });
  process.stdin.on('end', () => process.exit(7));
} else if (role === 'channel') {
  process.on('message', (message) => { if (message === 'end') return process.disconnect(); process.send({ got: message, cwd: process.cwd(), own: process.env.OWN, argv: process.argv.slice(2), execArgv: process.execArgv, connected: process.connected }); });
} else if (role === 'deeper') {
  const depth = Number(process.argv[3]);
  log(depth ? `${depth} ${execFileSync(node, [__filename, 'deeper', depth - 1])}`.trim() : 'bottom');
} else if (role === 'stays') {
  process.on('SIGTERM', () => { log('told to end'); process.exit(3); }); log('up'); setInterval(() => {}, 1000);
} else (async () => {
  log('eval', show(spawnSync(node, ['-e', 'console.log(process.argv.length, process.version, 6 * 7); console.error("oh")'])));
  log('print', execFileSync(node, ['-p', '[1,2].map(String)']).toString().trim());
  log('input', show(spawnSync(node, [], { input: 'console.log("from the input")' })), show(spawnSync(node, ['-'], { input: 'process.exitCode = 5' })));
  log('throws', spawnSync(node, ['-e', 'throw new TypeError("no")']).status, spawnSync(node, ['-e', 'Promise.reject(new Error("no"))']).status, spawnSync(node, ['/no/such/file.js']).status);
  log('folder', show(spawnSync(node, ['-e', 'console.log(process.cwd(), process.env.ONLY, Object.keys(process.env).includes("HOME"))'], { cwd: os.tmpdir(), env: { ...process.env, ONLY: 'this', HOME: undefined } })));
  log('no variables', show(spawnSync(node, ['-p', 'Object.keys(process.env).length'], { env: {} })), execFileSync(node, ['-p', 'Object.keys(process.env).filter((name) => name.includes("CAULDRON")).length']).toString().trim());
  log('version', show(spawnSync(node, ['--version'])), show(spawnSync(node, ['--no-such-option'])).replace(/"[^"]*?: bad/, '"bad'));
  log('shell', execFileSync('sh', ['-c', `"${node}" -e 'console.log("in a shell")' | tr a-z A-Z; echo $?`]).toString().trim());
  log('killed', show(spawnSync(node, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 600, killSignal: 'SIGKILL' })));
  log('deeper', execFileSync(node, [__filename, 'deeper', '2']).toString().trim());
  log('several', (await Promise.all(Array.from({ length: 6 }, (_, index) => new Promise((done) => execFile(node, ['-e', `setTimeout(() => console.log(${index}), 20)`], (error, stdout) => done(error ? error.message : stdout.trim())))))).join(' '));
  log('large', createHash(execFileSync(node, ['-e', 'process.stdout.write(Buffer.alloc(3_000_000, "abcdefg"))'], { maxBuffer: 2 ** 23 })));

  const server = spawn(node, [__filename, 'server']); let text = ''; server.stdout.setEncoding('utf8').on('data', (data) => { text += data; });
  for (const word of ['one', 'zwei ü', 'x'.repeat(100_000)]) { server.stdin.write(`${word}\n`); while (!text.endsWith('\n')) await once(server.stdout, 'data'); log('server', text.length > 100 ? text.length : text.trim()); text = ''; }
  server.stdin.end(); log('server ends', ...(await once(server, 'exit')));

  const child = fork(__filename, ['channel', 'a b'], { cwd: '/', env: { ...process.env, OWN: 'mine' }, execArgv: ['--no-warnings'] });
  child.send({ list: [1, null, 'ü'] }); log('channel', JSON.stringify((await once(child, 'message'))[0])); child.send('end'); await once(child, 'disconnect'); log('channel ends', ...(await once(child, 'exit')));

  const stays = spawn(node, [__filename, 'stays']); await once(stays.stdout, 'data'); stays.kill(); const said = once(stays.stdout, 'data'); log('told', ...(await once(stays, 'exit')), String((await said)[0]).trim());
  const own = path.join(os.tmpdir(), 'program.js'); fs.writeFileSync(own, `#!${node}\nconsole.log('a script', process.argv.slice(2));\n`, { mode: 0o755 }); log('script', execFileSync(own, ['x']).toString().trim()); fs.unlinkSync(own);
  const inherits = spawn(node, ['-e', 'console.log("same output")'], { stdio: 'inherit' }); await once(inherits, 'exit');
  exec(`"${node}" -e "process.exit(9)"`, (error) => log('exec', error.code));
})();
function createHash(data) { return require('crypto').createHash('md5').update(data).digest('hex'); }
