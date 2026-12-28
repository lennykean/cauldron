// Real programs use the name server, Scry and the settings for tools, in the real Docker:
//
//   node test/real-programs/run.ts [names of tests]
//
// Needs the internet. rig.ts plays the machine. This shows that programs with musl, glibc and Go
// get what they expect, and how long it takes them. Scry runs in Node here, so it reaches every
// site, as in the extension. What sites allow a web page is another matter.
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { limitThisScript } from '../../../tools/limit.ts';
import { RESOLV_CONF } from '../../src/dns.ts';
import { addToolSettings } from '../../src/tool-settings.ts';

limitThisScript({ megabytes: 1000, seconds: 900 });

const root = fileURLToPath(new URL('../../..', import.meta.url));
const registry = process.env.CAULDRON_MIRROR ?? 'docker.io';
const image = (name: string) => `${registry}/library/${name}`;
const RIG = `cauldron-outside-rig-${process.pid}`;

const docker = (args: string[], options = {}) => execFileSync('docker', args, { encoding: 'utf8', ...options }) as string;

/** Starts the rig, and calls `use` with a function that runs a shell script in an image. */
async function withRig(mode: 'scry' | 'bridge', use: (run: (name: string, script: string) => string, log: string[]) => void): Promise<void> {
  docker(['create', '--rm', '--interactive', '--name', RIG, '--cap-add', 'NET_ADMIN', '-e', 'VERBOSE', '--workdir', '/cauldron/machine/test/real-programs', image('node:24-alpine'), 'node', 'rig.ts', mode]);
  try {
    // Without what macOS notes about files, which Linux does not take.
    const files = execFileSync('tar', ['-c', '--no-xattrs', '-C', root, 'machine/src', 'machine/package.json', 'machine/test/real-programs', 'scry/src'], {
      maxBuffer: 1 << 28,
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    execFileSync('docker', ['cp', '-', `${RIG}:/cauldron`], { input: files, stdio: ['pipe', 'ignore', 'inherit'] });
    const log: string[] = [];
    // The rig ends with its input. So it also ends when this script is killed.
    const rig = spawn('docker', ['start', '--attach', '--interactive', RIG], { stdio: ['pipe', 'pipe', 'inherit'] });
    const ready = Promise.withResolvers<void>();
    rig.stdout.on('data', (data: Buffer) => {
      log.push(...data.toString().trim().split('\n'));
      if (log.includes('READY')) ready.resolve();
    });
    rig.on('exit', () => ready.reject(new Error(`The rig has ended: ${log.join('\n')}`)));
    await ready.promise;
    const env = addToolSettings([], { place: 'extension', bridge: false }).flatMap((entry) => ['-e', entry]);
    use((name, script) => {
      const all = `printf '${RESOLV_CONF.replaceAll('\n', '\\n')}' > /etc/resolv.conf\n${script}`;
      return docker(['run', '--rm', '--name', `${RIG}-program`, '--network', `container:${RIG}`, ...env, image(name), 'timeout', '200', 'sh', '-c', all], { stdio: ['ignore', 'pipe', 'pipe'] });
    }, log);
    // The rig only gets to say something while nothing else runs here.
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const line of log.filter((line) => line.startsWith('REFUSED'))) console.log(`      ${line}`);
  } finally {
    docker(['rm', '--force', RIG], { stdio: 'ignore' });
  }
}

/**
 * Defines `t`, which runs a command, and prints how long it took and how it ended. The clock of
 * Alpine's `date` has no milliseconds, so this one has steps of 10.
 */
const timed = `t() { read s x < /proc/uptime; "$@"; c=$?; read e x < /proc/uptime; echo "[$(( (\${e%.*}\${e#*.} - \${s%.*}\${s#*.}) * 10 )) ms, exit $c] $*"; }`;

interface Test {
  name: string;
  image: string;
  mode?: 'bridge';
  script: string;
  /** What the output has to contain. The commands are in there too, so look for what only a success prints. */
  expect: RegExp[];
}

const LOOKUPS = `
${timed}
t getent hosts db; t getent hosts postgres.app; t getent hosts missing; t getent hosts deb.debian.org; t getent hosts host.docker.internal; t getent hosts scry`;

const FOUND = [
  /^172\.30\.0\.3\s+db/m,
  /^172\.30\.0\.3\s+postgres\.app/m,
  /exit 2\] getent hosts missing/,
  /^198\.18\.\d+\.\d+\s+deb\.debian\.org/m,
  /^192\.168\.65\.254\s+host\.docker\.internal/m,
  /^198\.18\.0\.1\s+scry/m,
];

const REAL_LOOKUPS = `${timed}
t getent hosts example.com; t getent hosts example.com; t getent hosts this-name-does-not-exist.example.com; t getent hosts db`;

const REALLY_FOUND = [/^(\d+\.){3}\d+\s+example\.com/m, /exit 2\] getent hosts this-name/, /^172\.30\.0\.3\s+db/m];

const TESTS: Test[] = [
  { name: 'names with musl', image: 'python:3.13-alpine', script: LOOKUPS, expect: FOUND },
  { name: 'names with glibc', image: 'debian:stable-slim', script: LOOKUPS, expect: FOUND },
  { name: 'apt', image: 'debian:stable-slim', script: `${timed}\nt apt-get update; t apt-get install -y --no-install-recommends tree >/dev/null; tree --version`, expect: [/exit 0\] apt-get update/, /tree v/] },
  { name: 'pip', image: 'python:3.13-alpine', script: `${timed}\nt pip install --no-cache-dir --disable-pip-version-check six flask; python -c 'import flask; print("flask is here")'`, expect: [/Successfully installed/, /flask is here/] },
  { name: 'npm', image: 'node:24-alpine', script: `${timed}\nmkdir /app; cd /app; npm init -y >/dev/null; t npm install --no-audit --no-fund express; node -e 'require("express"); console.log("express is here")'`, expect: [/added \d+ packages/, /express is here/] },
  { name: 'git', image: 'node:24-bookworm', script: `${timed}\nt git clone https://github.com/octocat/Hello-World.git /x; git -C /x log --oneline | head -1`, expect: [/exit 0\] git clone/, /Merge pull request/] },
  { name: 'go', image: 'golang:1.25-alpine', script: `${timed}\nmkdir /app; cd /app; go mod init x 2>/dev/null; t go get golang.org/x/text@v0.21.0; grep text go.mod; wc -l go.sum`, expect: [/exit 0\] go get/, /golang\.org\/x\/text v0\.21\.0/, /[1-9]\d* go\.sum/] },
  {
    name: 'HTTPS without the bridge fails at once',
    image: 'node:24-alpine',
    script: `${timed}\nt node -e 'const start = Date.now(); fetch("https://api.stripe.com/v1/charges").catch(({ cause }) => console.log(cause.code + " after " + (Date.now() - start) + " ms"))'`,
    expect: [/^(ECONNRESET|ENETUNREACH) after \d{1,3} ms/m],
  },
  { name: 'real names with musl', image: 'python:3.13-alpine', mode: 'bridge', script: REAL_LOOKUPS, expect: REALLY_FOUND },
  { name: 'real names with glibc', image: 'debian:stable-slim', mode: 'bridge', script: REAL_LOOKUPS, expect: REALLY_FOUND },
];

const wanted = process.argv.slice(2);
const chosen = TESTS.filter(({ name }) => !wanted.length || wanted.some((word) => name.includes(word)));
let failed = 0;
for (const mode of ['scry', 'bridge'] as const) {
  const tests = chosen.filter((test) => (test.mode ?? 'scry') === mode);
  if (!tests.length) continue;
  await withRig(mode, (run) => {
    for (const { name, image, script, expect } of tests) {
      let output: string;
      try {
        output = run(image, script);
      } catch (error) {
        const { stdout, stderr } = error as { stdout: string; stderr: string };
        output = `${stdout}${stderr}`;
      }
      const missing = expect.filter((pattern) => !pattern.test(output));
      failed += missing.length ? 1 : 0;
      console.log(`${missing.length ? 'FAILED' : 'ok    '} ${name}`);
      const shown = missing.length ? output.split('\n').slice(-25) : output.split('\n').filter((line) => /^\[\d+ ms/.test(line));
      for (const line of shown) console.log(`      ${line.slice(0, 200)}`);
      if (missing.length) console.log(`      missing: ${missing.join('  ')}`);
    }
  });
}
process.exitCode = failed ? 1 : 0;
