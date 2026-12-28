// For core/test/node-worker: starts two programs, and waits until somebody ends the worker.
const { spawn } = require('node:child_process');

spawn('sleep', ['9801'], { stdio: 'ignore' });
spawn('sleep', ['9802'], { stdio: 'ignore', detached: true });
setInterval(() => {}, 1000);
