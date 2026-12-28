// Prints the same with every Node: messages between a program and its child, in both directions.
const { fork } = require('child_process');
if (process.argv[2] === 'child') {
  process.on('message', (message) => {
    if (message.end) { process.send({ last: true }, () => process.disconnect()); return; }
    process.send({ got: message, text: 'é😀'.repeat(3), size: JSON.stringify(message).length });
  });
  process.on('disconnect', () => { console.log('child: disconnected, connected =', process.connected); process.exitCode = 7; });
  process.send('ready');
} else {
  const child = fork(__filename, ['child'], { stdio: ['pipe', 'pipe', 'inherit', 'ipc'], execArgv: [] });
  let count = 0;
  child.stdout.setEncoding('utf8').on('data', (text) => process.stdout.write(`from the child's output: ${text}`));
  child.on('message', (message) => {
    console.log('parent got', typeof message === 'object' ? { ...message, got: message.got && Object.keys(message.got) } : message);
    if (count === 0) child.send({ n: 1, list: [1, 2, 3], nested: { a: null } });
    if (count === 1) child.send({ big: 'x'.repeat(300_000) });
    if (count === 2) child.send({ end: true });
    count++;
  });
  child.on('disconnect', () => console.log('parent: disconnected'));
  child.on('exit', (code, signal) => console.log('exit', code, signal));
  child.on('close', (code) => console.log('close', code));
}
