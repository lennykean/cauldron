// Starting other programs, and talking to them.
const { exec, execFile, execFileSync, execSync, fork, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');

if (process.argv[2] === 'child') {
  process.on('message', (message) => {
    if (message === 'stop') process.exit(6);
    process.send({ squared: message * message, connected: process.connected });
  });
  process.send('ready');
} else {
  main();
}

async function main() {
  console.log(execSync('echo from a shell').toString(), execFileSync('echo', ['a b', 'c'], { encoding: 'utf8' }));
  const result = spawnSync('sh', ['-c', 'cat; echo $NAME >&2; exit 3'], { input: 'input', env: { ...process.env, NAME: 'env' } });
  console.log(result.status, result.signal, result.stdout.toString(), result.stderr.toString());
  console.log(spawnSync('nosuchprogram').error.code);
  try {
    execSync('exit 4', { stdio: 'pipe' });
  } catch (error) {
    console.log(error.status, error.message);
  }

  console.log(await promisify(exec)('echo $0 | tr a-z A-Z'));
  await promisify(execFile)('false').catch((error) => console.log(error.code));

  const cat = spawn('cat');
  cat.stdin.end('through cat');
  console.log((await cat.stdout.toArray()).toString(), await once(cat, 'close'));

  const sleeper = spawn('sleep', ['1000']);
  sleeper.kill();
  console.log(await once(sleeper, 'exit'));
  const late = spawnSync('sleep', ['1000'], { timeout: 100 });
  console.log(late.signal, late.error.code);

  const long = spawn('sh', ['-c', 'seq 1 200000']);
  let bytes = 0;
  for await (const chunk of long.stdout) bytes += chunk.length;
  console.log(bytes);

  const many = Array.from({ length: 10 }, (_, i) => once(spawn('sh', ['-c', `exit ${i}`]), 'exit'));
  console.log((await Promise.all(many)).map(([code]) => code));

  const child = fork(__filename, ['child']);
  console.log((await once(child, 'message'))[0]);
  for (const number of [2, 3]) {
    child.send(number);
    console.log((await once(child, 'message'))[0]);
  }
  child.send('stop');
  console.log(await once(child, 'exit'));

  const shell = spawn('sh', ['-c', 'echo inherited'], { stdio: 'inherit' });
  await once(shell, 'exit');
}
