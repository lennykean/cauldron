// Signals, and errors that nobody catches.
const { spawn } = require('node:child_process');
const { once } = require('node:events');

if (process.argv[2] === 'child') {
  process.on('SIGTERM', () => {
    console.log('child got SIGTERM');
    process.exit(0);
  });
  setInterval(() => {}, 1000);
  console.log('ready');
} else {
  main();
}

async function main() {
  // Waiting for a signal does not keep Node running.
  setInterval(() => {}, 1000);
  process.on('SIGUSR2', (signal, number) => console.log(signal, number));
  process.kill(process.pid, 'SIGUSR2');
  await once(process, 'SIGUSR2');

  const child = spawn(process.execPath, [__filename, 'child'], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.on('data', (text) => process.stdout.write(text));
  await once(child.stdout, 'data');
  child.kill('SIGTERM');
  console.log(await once(child, 'close'));

  const stubborn = spawn('sh', ['-c', 'trap "" TERM; echo ready; while :; do sleep 0.1; done']);
  await once(stubborn.stdout, 'data');
  stubborn.kill();
  setTimeout(() => stubborn.kill('SIGKILL'), 100);
  console.log(await once(stubborn, 'exit'));

  try {
    process.kill(999999, 0);
  } catch (error) {
    console.log(error.code);
  }
  process.on('unhandledRejection', (error) => {
    console.log('unhandled', error.message);
    throw new Error('the last one');
  });
  process.on('uncaughtException', (error, origin) => {
    console.log(origin, error.message);
    process.exit(7);
  });
  Promise.reject(new Error('nobody waits for this'));
}
