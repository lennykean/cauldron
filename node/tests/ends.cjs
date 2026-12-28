// A process ends when nothing keeps it, whatever still waits: a timer that does not count.
setTimeout(() => console.log('too late'), 100_000).unref();
process.on('exit', (code) => console.log('ends', code));
