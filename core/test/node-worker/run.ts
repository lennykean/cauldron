/**
 * Runs scripts with our Node in a worker of a page, see node/README.md, and compares what they write with what the Node
 * of the image writes in the same container:
 *
 *     npm run node-worker                     all of node/tests
 *     npm run node-worker -- FILE.cjs...      these files, wherever they are
 *     npm run node-worker -- --alone FILE     only prints what ours writes
 *     npm run node-worker -- --nowhere FILE   the same where there is no container
 *     npm run node-worker -- --own NAME...    these of Node's own tests, such as `blocklist` for test/parallel/test-blocklist.js
 *     npm run node-worker -- --outside        only what goes to other computers, with cauldron-bridge and without it
 *
 * It needs node/dist, cli/tools/dist and what the machine needs, see ../machine/run.ts.
 */

import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { finish } from '../../../tools/finish.ts';
import { build } from 'vite';
import { startChrome } from '../../../machine/chrome/chrome.ts';
import { buildFiles } from '../../../machine/build.ts';
import { builtBridge, NOT_BUILT } from '../../../server/bridge.ts';
import { startServer } from '../../../server/serve.ts';
import { fixturesOf, OPTIONS, ownTests } from './own.ts';
import { SITE, startSites, type Sites } from './sites.ts';

const IMAGE = 'node:24-alpine';
/** Has no Node of its own. */
const BARE = 'alpine:latest';
const PATIENCE = 60_000;

const root = resolve(import.meta.dirname, '../../..');
const isNowhere = process.argv.includes('--nowhere');
const isAlone = isNowhere || process.argv.includes('--alone');
const isOutside = process.argv.includes('--outside');

const work = `${root}/core/.work`;
mkdirSync(work, { recursive: true });
const folder = mkdtempSync(join(work, 'node-worker-'));
const names = process.argv.slice(2).filter((argument) => !argument.startsWith('--'));
const chosen = process.argv.includes('--own') ? await ownTests(names, `${folder}-own`) : names.map((path) => resolve(path));
const fixtures = process.argv.includes('--own') ? fixturesOf(chosen, `${folder}-own`) : [];
const tests = `${root}/node/tests`;
const all = readdirSync(tests).filter((name) => name.endsWith('.cjs')).map((name) => join(tests, name));
/** Some are only there for others. */
const scripts = isOutside ? [] : chosen.length ? chosen : all.filter((path) => !/-(server|client|certificates|keys)\.cjs$/.test(path));
const files = [...new Set([...all, ...scripts])];

let failures = 0;
try {
  await prepare();
  await runAll();
} finally {
  for (const one of [folder, `${folder}-own`]) rmSync(one, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
await finish(failures ? 1 : 0);

async function prepare(): Promise<void> {
  await build({
    configFile: false,
    root: import.meta.dirname,
    base: './',
    logLevel: 'warn',
    worker: { format: 'es' },
    build: { outDir: folder, emptyOutDir: true, target: 'chrome137', assetsInlineLimit: 0, chunkSizeWarningLimit: 2000 },
  });
  const put = (path: string, bytes: Uint8Array) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), bytes);
  };
  for (const [name, bytes] of await buildFiles()) put(`machine/${name}`, bytes);
  put('node-24.js', readFileSync(`${root}/node/dist/node-24.js`));
  put('tools.wasm', readFileSync(`${root}/cli/tools/dist/cauldron-tools.wasm`));
  for (const path of files) put(`tests/${basename(path)}`, readFileSync(path));
  for (const name of fixtures) put(`fixtures/${name}`, readFileSync(`${folder}-own/test/fixtures/${name}`));
}

async function runAll(): Promise<void> {
  const mirror = process.env.CAULDRON_MIRROR;
  const sites = chosen.length ? undefined : await startSites();
  const server = await startServer({ folder, port: 0, bridge: builtBridge(), allow: ['127.0.0.1'], mirrors: mirror ? { 'docker.io': `http://${mirror}` } : undefined });
  const chrome = await startChrome(undefined, { flags: sites?.flags });
  try {
    const page = await chrome.openPage(`${server.origin}/`, { onConsole: (type, text) => console.log(`  [${type}] ${text}`), keepsFiles: true });
    const ask = (what: string) => page.evaluate(`new Promise((done, fail) => { const look = () => globalThis.play ? ${what}.then(done, (error) => fail(error)) : setTimeout(look, 20); look(); })`);
    await ask(`begin(${JSON.stringify([IMAGE, BARE])}, ${JSON.stringify(files.map((path) => basename(path)))})`);
    for (const name of fixtures) await ask(`give('/fixtures/${name}')`);
    for (const path of scripts) {
      const [first] = readFileSync(path, 'utf8').split('\n', 1);
      const args = [...(first!.startsWith(OPTIONS) ? first!.slice(OPTIONS.length).trim().split(' ') : []), `/tests/${basename(path)}`];
      const ours = await ask(isNowhere ? `nowhere(${JSON.stringify(readFileSync(path, 'utf8'))})` : `play(${JSON.stringify(args)}, ${PATIENCE})`);
      const time = `${ours.milliseconds.toFixed(0)} ms`;
      if (isAlone) {
        console.log(`${ours.output}\n${basename(path)}: ${ours.code}, ${time}`);
        continue;
      }
      const theirs = await ask(`run(${JSON.stringify(['node', ...args])})`);
      const isSame = withoutTimes(ours.output) === withoutTimes(theirs.output) && ours.code === theirs.code;
      console.log(`${isSame ? '✔' : '✖'} ${basename(path)} (${time})`);
      if (isSame) continue;
      failures++;
      showDifference(withoutTimes(theirs.output), withoutTimes(ours.output));
      if (ours.code !== theirs.code) console.log(`    ends with ${ours.code} instead of ${theirs.code}`);
    }
    if (!chosen.length && !isOutside) await runSpecial(ask);
    if (sites) await runOutside(ask, sites);
  } finally {
    await chrome.close();
    await server.close();
    sites?.close();
  }
}

function report(isGood: boolean, name: string, problem = ''): void {
  console.log(`${isGood ? '✔' : '✖'} ${name}`);
  if (isGood) return;
  failures++;
  console.log(`    ${problem.slice(0, 3000)}`);
}

/** What has nothing to compare with. */
async function runSpecial(ask: (what: string) => Promise<any>): Promise<void> {
  for (const name of await ask('Promise.resolve(liars)')) {
    const outcome = await ask(`lie(${JSON.stringify(name)}, '/tests/buffers.cjs', 8000)`);
    report(outcome.code !== -2, `a program that ${name} (${outcome.code}, ${outcome.milliseconds.toFixed(0)} ms)`, outcome.output);
  }
  // A wrong answer ends the program, so the others may not hear anything any more. But they never hear that all is well.
  const five = (...first: string[]) => Array.from({ length: 5 }, (_, index) => `${index} ${first[index] ?? 'EIO'}`);
  for (const [name, wanted, count] of [
    ['has a wrong answer among good ones', five('is there', 'is there'), 0],
    ['ends in the middle', five(), 0],
    ['shows no file', five('EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM'), 5],
  ] as const) {
    const outcome = await ask(`lieToFive(${JSON.stringify(name)})`);
    const lines = outcome.output.trim().split('\n').filter(Boolean);
    const isGood = outcome.code !== -2 && lines.length >= count && lines.every((line: string, index: number) => line === wanted[index]);
    report(isGood, `five requests at once, and a program that ${name} (${outcome.code}, ${lines.length} heard)`, outcome.output);
  }
  const missing = await ask(`play(['/tests/buffers.cjs'], 8000, openMissing())`);
  report(missing.code === -1 && /does not start: ./.test(missing.output), 'a container without the program', `${missing.code}: ${missing.output}`);

  const nowhere = await ask(`nowhere(${JSON.stringify(`const fs = require('fs'), log = (error) => console.log(error.message);
    try { fs.readFileSync('/etc/passwd'); } catch (error) { log(error); }
    fs.promises.writeFile('/a', '').catch(log).then(() => fetch('https://example.com')).catch((error) => log(error.cause)).then(() => {
      require('child_process').execFile('/bin/ls').on('error', log);
    });`)})`);
  const says = 'ENXIO: there is no container in this window';
  report(nowhere.output.startsWith(`${says}, open '/etc/passwd'\n${says}, open '/a'\ngetaddrinfo EAI_AGAIN example.com\n`) && /spawn[^\n]* ENXIO/.test(nowhere.output),
    'without a container, a program begins, and hears that there is none when it wants something of it', `${nowhere.code}: ${nowhere.output}`);

  const alone = await ask(`nowhere(${JSON.stringify(`const { Worker } = require('worker_threads'), flag = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker("const { parentPort, workerData } = require('worker_threads'); parentPort.postMessage('from a thread'); Atomics.store(workerData, 0, 1); Atomics.notify(workerData, 0)", { eval: true, workerData: flag });
    console.log(Atomics.wait(flag, 0, 0, 10000)); worker.on('message', console.log).on('exit', console.log);`)})`);
  report(alone.output === 'ok\nfrom a thread\n0\n' && alone.code === 0, 'without a container, there are threads', `${alone.code}: ${alone.output}`);

  // What an extension does, for which the page brings the program.
  const program = `globalThis.cauldronProgram = { file: '/tests/program.cjs', run(_, require) {
    const tls = require('tls'), certs = require('./tls-certificates.cjs');
    const server = tls.createServer(certs.expired, (socket) => socket.on('error', () => {}).end()).listen(0, () => {
      const visit = (then) => tls.connect({ port: server.address().port, servername: 'localhost', ca: certs.ca.cert, checkServerIdentity() {} })
        .on('error', ({ code }) => (console.log(code), then())).on('secureConnect', function () { console.log('connected'); this.destroy(); then(); });
      visit(() => { process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; visit(() => server.close()); });
    });
  } };`;
  const env = { NODE_TLS_REJECT_UNAUTHORIZED: '0', NODE_NO_WARNINGS: '1' };
  const checked = await ask(`play([], 8000, undefined, ${JSON.stringify(env)}, ${JSON.stringify(program)})`);
  const isChecked = checked.code === 0 && /of the container does not count for extensions[^\n]*\nCERT_HAS_EXPIRED\nconnected\n$/.test(checked.output);
  report(isChecked, 'the container cannot switch off the check of certificates for an extension, but the extension can', `${checked.code}: ${checked.output}`);

  const noRandom = 'crypto.getRandomValues = () => { throw new Error("no random numbers"); };';
  const dull = await ask(`play(['/tests/tls.cjs'], 8000, undefined, {}, ${JSON.stringify(noRandom)})`);
  report(dull.code !== 0 && dull.code !== -2 && /no random numbers/.test(dull.output) && !/secure true/.test(dull.output), 'without random numbers of the browser, nothing is encrypted', `${dull.code}: ${dull.output}`);

  // Node starts itself again, where there is none.
  const { output: wanted } = await ask(`run(['node', '/tests/nodes.cjs'])`);
  await ask(`use('${BARE}')`);
  const { code: isThere } = await ask(`run(['sh', '-c', 'command -v node'])`);
  const bare = await ask(`play(['/tests/nodes.cjs'], ${PATIENCE})`);
  report(isThere !== 0 && bare.code === 0 && bare.output === wanted, `Node starts itself in a container that has none (${bare.milliseconds.toFixed(0)} ms)`, bare.output);
  const waiting = await ask(`left('/calls|libexec/node|cauldron-node')`);
  report(!waiting && !(await ask(`run(['sh', '-c', 'ls /tmp'])`)).output.includes('cauldron'), 'nothing of that is left', waiting);
  // In all the ways that there are, each with a call on its way.
  const ends = `globalThis.cauldronProgram = { file: '/tests/program.cjs', async run(_, require) {
    const busy = 'const fs = require("fs"); fs.close(fs.openSync("/etc/passwd"), () => {});';
    for (const code of [
      busy + 'process.exit(7)',
      'const fs = require("fs"), fd = fs.openSync("/dev/zero"); for (let i = 0; i < 6; i++) fs.read(fd, Buffer.alloc(1048576), () => {}); process.exit(5)',
      busy + 'throw new Error("mine")',
      'process.on("uncaughtException", () => { throw new Error("mine") });' + busy + 'throw new Error("first")',
      busy + 'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)',
      'process.on("SIGTERM", () => {' + busy + 'process.exit(3) }); process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000)',
    ]) await new Promise((done) => require('child_process').execFile(process.execPath, ['-e', code],
      (error, _, errors) => done(console.log(error?.signal ?? error?.code, /Error: mine/.test(errors)))));
  } };`;
  const slow = await ask(`play([], ${PATIENCE}, openSlowDoors(), {}, ${JSON.stringify(ends)})`);
  report(slow.code === 0 && slow.output === '7 false\n5 false\n1 true\n7 true\nSIGTERM false\n3 false\n', 'programs end as they say, also if that is slower than the end of their worker', `${slow.code}: ${slow.output}`);
  await runWalls(ask);
  await ask(`use('${IMAGE}')`);

  await ask(`play(['/tests/children-server.cjs'], 5000)`);
  await new Promise((done) => setTimeout(done, 1500));
  const left = await ask(`left('sleep 98')`);
  report(left.trim() === 'sleep 9802', 'when the worker is gone, its programs are as well, and not those with a session of their own', left);
}

/** A Node that ours has started reaches no more than ours. */
async function runWalls(ask: (what: string) => Promise<any>): Promise<void> {
  let hits = 0;
  const site = createServer((_, response) => {
    hits++;
    response.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/javascript', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'cross-origin' }).end();
  }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const { port } = site.address() as AddressInfo;
  // The browser's own `fetch` is out of reach for programs, and its `import` is not. One set of rules has both.
  const visit = `const wait = setTimeout(() => {}, 5000); new Function("return import('http://127.0.0.1:${port}/')")().then(() => 'reached', () => 'refused').then(console.log).then(() => clearTimeout(wait))`;
  const program = `globalThis.cauldronProgram = { file: '/tests/program.cjs', run(_, require) {
    const visit = ${JSON.stringify(visit)};
    eval(visit).then(() => console.log(require('child_process').execFileSync(process.execPath, ['-e', visit]).toString()));
  } };`;
  // Those of the editor, see the patch 15.
  const policy = `connect-src 'self' https://*:443 wss://*:443; script-src 'self' 'unsafe-eval' 'unsafe-inline' https://*:443 blob:`;
  for (const [rules, answer, seen] of [['', 'reached', 2], [policy, 'refused', 0]] as const) {
    hits = 0;
    const { code, output } = await ask(`play([], 20000, undefined, {}, ${JSON.stringify(program)}, ${JSON.stringify(rules)})`);
    report(code === 0 && output === `${answer}\n${answer}\n\n` && hits === seen, rules ? 'with the rules of the editor, neither Node reaches this PC' : 'without rules, both Nodes reach this PC, so the next test says something', `${code}, ${hits} requests: ${output}`);
  }
  site.close();
}

/** Sites outside of the page, and what somebody on the way would show instead of them. */
async function runOutside(ask: (what: string) => Promise<any>, { ports, hits }: Sites): Promise<void> {
  const args = ['/tests/outside-client.cjs', ...ports.map(String)];
  const env = { NODE_EXTRA_CA_CERTS: '/tests/ca.pem' };
  const client = () => ask(`play(${JSON.stringify(args)}, ${PATIENCE}, undefined, ${JSON.stringify(env)})`);
  await ask(`run(['node', '-e', 'fs.writeFileSync("/tests/ca.pem", require("/tests/tls-certificates.cjs").ca.cert)'])`);

  await ask('setBridge(false)');
  const { output } = await client();
  const [good] = ports;
  const wanted = readFileSync(`${root}/node/tests/outside-client.txt`, 'utf8').replaceAll('GOOD', `${good}`);
  report(output === wanted, 'https without cauldron-bridge, through the browser', output);
  report(!hits.length, 'without it, no request reaches a site with a certificate that is not good', hits.join(' '));
  const refused = await ask('setBridge(false)');
  report(refused.some(({ host, port, reason }: any) => host === SITE && port === good && reason === 'bridgeOff'), 'the person reads what needs it', JSON.stringify(refused));

  if (!builtBridge()) return console.log(`- https with cauldron-bridge: ${NOT_BUILT}`);
  await ask('setBridge(true)');
  await ask(`run(['sh', '-c', 'echo "$(getent hosts host.docker.internal | cut -d" " -f1) ${SITE}" >> /etc/hosts'])`);
  hits.length = 0;
  const ours = await client();
  const theirs = await ask(`run(['env', 'NODE_EXTRA_CA_CERTS=/tests/ca.pem', 'node', ...${JSON.stringify(args)}])`);
  report(ours.output === theirs.output && /^good: 200 /.test(ours.output), 'https with cauldron-bridge, as the Node of the image', ours.output);
  if (ours.output !== theirs.output) showDifference(theirs.output, ours.output);
}

/** The first lines that are not the same. */
/** Node's own test runner writes how long each took, and warnings begin with the number of the process. */
function withoutTimes(output: string): string {
  return output.replace(/\(\d+(\.\d+)?ms\)/g, '(…ms)').replace(/\(node:\d+\)/g, '(node:…)').replace(/^(ℹ duration_ms) .*$/gm, '$1');
}

function showDifference(wanted: string, found: string): void {
  const [want, have] = [wanted.split('\n'), found.split('\n')];
  const at = want.findIndex((line, index) => line !== have[index]);
  if (at < 0 && have.length <= want.length) return;
  const from = at < 0 ? want.length : at;
  for (const line of want.slice(from, from + 5)) console.log(`    - ${line.slice(0, 300)}`);
  for (const line of have.slice(from, from + 12)) console.log(`    + ${line.slice(0, 300)}`);
}
