// What a program knows about itself, and how it ends.
const os = require('node:os');

console.log(process.platform, process.arch, typeof process.pid, process.argv.slice(2), process.cwd());
console.log(process.env.GREETING, process.env.HOME, process.execPath, process.title, os.EOL === '\n');
console.log(os.hostname(), os.type(), os.endianness(), os.cpus().length > 0, os.totalmem() > 1e8, os.freemem() > 0);
console.log(os.userInfo().username, os.homedir(), os.tmpdir(), os.loadavg().length, os.uptime() > 0);
const { lo } = os.networkInterfaces();
console.log(lo.find(({ family }) => family === 'IPv4'));
const memory = process.memoryUsage();
console.log(memory.rss > memory.heapUsed / 10, memory.heapTotal > 0, process.resourceUsage().maxRSS > 1000);
console.log(process.uptime() > 0, process.hrtime.bigint() > 0n, process.umask().toString(8), process.getuid());
process.stdout.write('no newline at the end of this');
console.error('\nto standard error');
process.on('exit', (code) => console.log(`exit handler: ${code}`));
process.exitCode = 5;
