// Scry on an ordinary web page, where it only reaches sites that allow it:
//
//   node test/run-page.ts          with sites on this PC that Chrome takes for public ones
//   node test/run-page.ts --real   with the real sites that tools need. This shows which of them allow it
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { startChrome } from '../../machine/chrome/chrome.ts';
import { startServer } from '../../server/serve.ts';
import type { Asked } from './page/worker.ts';

const isReal = process.argv.includes('--real');

/** What tools ask for on their way to a package. */
const REAL_SITES = [
  'registry.npmjs.org/left-pad', 'registry.yarnpkg.com/left-pad', 'pypi.org/simple/six/', 'files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl',
  'proxy.golang.org/golang.org/x/text/@v/list', 'sum.golang.org/latest', 'static.crates.io/crates/libc/libc-0.2.0.crate', 'index.crates.io/li/bc/libc',
  'github.com/octocat/Hello-World.git/info/refs?service=git-upload-pack', 'raw.githubusercontent.com/octocat/Hello-World/master/README',
  'deb.debian.org/debian/dists/stable/InRelease', 'dl-cdn.alpinelinux.org/alpine/latest-stable/main/x86_64/APKINDEX.tar.gz', 'rubygems.org/versions', 'repo.maven.apache.org/maven2/',
];

/** `open.test` lets every page read from it, and the others do not. */
async function answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.headers.host?.startsWith('open.test')) response.setHeader('Access-Control-Allow-Origin', '*');
  // The browser asks this first when there is a login. Pages do not see it.
  if (request.method === 'OPTIONS') return void response.writeHead(204, { 'Access-Control-Allow-Headers': 'authorization' }).end();
  const { pathname, searchParams } = new URL(request.url!, 'http://x');
  if (pathname === '/moved') return void response.writeHead(302, { Location: '/hello' }).end();
  if (pathname === '/inside') return void response.writeHead(307, { Location: `http://127.0.0.1:${insidePort}/inside` }).end();
  if (pathname === '/missing') return void response.writeHead(404).end('not here');
  if (pathname === '/index') {
    response.setHeader('Content-Type', 'application/vnd.npm.install-v1+json');
    return void response.end(JSON.stringify({ dist: { tarball: 'https://open.test/a.tgz' }, readme: 'x'.repeat(Number(searchParams.get('size'))) }));
  }
  if (pathname === '/upload') {
    let size = 0;
    for await (const chunk of request) size += chunk.length;
    return void response.end(`${request.method} ${size}`);
  }
  response.end(`hello, the login is ${request.headers.authorization ?? 'missing'}, and the cookie is ${request.headers.cookie ?? 'missing'}`);
}

/** Joins the pieces of an answer that came in chunks. */
function joinChunks(answer: string): string {
  const at = answer.indexOf('\r\n\r\n') + 4;
  if (!/\r\nTransfer-Encoding: chunked\r\n/.test(answer.slice(0, at))) return answer;
  let result = answer.slice(0, at);
  for (let rest = answer.slice(at), size; (size = parseInt(rest, 16)) > 0; ) {
    const start = rest.indexOf('\r\n') + 2;
    result += rest.slice(start, start + size);
    rest = rest.slice(start + size + 2);
  }
  return result;
}

const folder = mkdtempSync(join(tmpdir(), 'cauldron-scry-'));
await build({ entryPoints: [join(import.meta.dirname, 'page/worker.ts')], outfile: join(folder, 'worker.js'), bundle: true, format: 'esm', platform: 'browser', target: 'chrome137', logLevel: 'warning' });
writeFileSync(join(folder, 'index.html'), `<!doctype html><script type="module">
  const worker = new Worker('worker.js', { type: 'module' });
  const waiting = new Map();
  worker.onmessage = ({ data }) => waiting.get(data.id)(data);
  let count = 0;
  globalThis.ask = (request) => new Promise((resolve) => {
    waiting.set(++count, resolve);
    worker.postMessage({ id: count, request });
  });
</script>`);
const sites = createServer((request, response) => void answer(request, response)).listen(0, '127.0.0.1');
await new Promise((resolve) => sites.once('listening', resolve));
const { port } = sites.address() as AddressInfo;
/** A program in the local network, which even lets every page read from it. */
const arrived: string[] = [];
const inside = createServer((request, response) => {
  arrived.push(`${request.method} ${request.url}`);
  response.writeHead(200, { 'Access-Control-Allow-Origin': '*' }).end('secret');
}).listen(0, '127.0.0.1');
await new Promise((resolve) => inside.once('listening', resolve));
const { port: insidePort } = inside.address() as AddressInfo;
const server = await startServer({ folder, port: 0 });
const chrome = await startChrome(undefined, isReal ? {} : { flags: [
  `--host-resolver-rules=MAP *.test 127.0.0.1:${port}`,
  // Chrome takes the sites for public ones, except for the one that a name in the local network leads to.
  `--ip-address-space-overrides=127.0.0.1:${port}=public`,
] });
let failed = 0;
try {
  console.log(chrome.version);
  const page = await chrome.openPage(`${server.origin}/`, { onConsole: (type, text) => isReal || /CORS|Failed to load/.test(text) || console.log(`  [${type}] ${text}`) });
  const ask = async (target: string, { method = 'GET', headers = [] as string[], body = '' } = {}): Promise<Asked> => {
    const lines = [`${method} ${target} HTTP/1.1`, 'Host: scry', 'Connection: close', ...headers, ...(body ? [`Content-Length: ${body.length}`] : [])];
    const asked: Asked = await page.evaluate(`ask(${JSON.stringify(`${lines.join('\r\n')}\r\n\r\n${body}`)})`);
    return { ...asked, answer: joinChunks(asked.answer) };
  };
  const check = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      console.log(`ok      ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAILED  ${name}\n${(error as Error).message}`);
    }
  };
  if (isReal) {
    for (const site of REAL_SITES) {
      const { answer, events, milliseconds } = await ask(`/https/${site}`);
      const [status] = answer.split('\r\n');
      console.log(`${events[0]?.kind === 'site-refuses' ? 'refuses' : 'allows '} ${milliseconds.toFixed(0).padStart(5)} ms  ${status!.padEnd(24)}  ${site}`);
    }
  } else {
    await check('a site that allows it answers', async () => {
      const { answer, events } = await ask('/http/open.test/hello');
      assert.match(answer, /^HTTP\/1\.1 200 OK\r\n/);
      assert.match(answer, /\r\n\r\nhello, the login is missing, and the cookie is missing$/);
      assert.deepEqual(events, []);
    });
    await check('a login goes along', async () => {
      const { answer } = await ask('/http/open.test/hello', { headers: ['Authorization: Basic YTpi'] });
      assert.match(answer, /the login is Basic YTpi/);
    });
    await check('errors of the site arrive as they are', async () => {
      assert.match((await ask('/http/open.test/missing')).answer, /^HTTP\/1\.1 404 [^]*\r\n\r\nnot here$/);
    });
    await check('the browser follows redirects', async () => {
      assert.match((await ask('/http/open.test/moved')).answer, /^HTTP\/1\.1 200 [^]*hello/);
    });
    await check('an upload arrives', async () => {
      const { answer } = await ask('/http/open.test/upload', { method: 'POST', headers: ['Content-Type: text/plain'], body: 'x'.repeat(100_000) });
      assert.match(answer, /\r\n\r\nPOST 100000$/);
    });
    await check('links in an index lead to Scry, unless it is too large to keep in memory', async () => {
      const [small, large] = [await ask('/http/open.test/index?size=10'), await ask('/http/open.test/index?size=2000000')];
      assert.match(small.answer, /"tarball":"http:\/\/scry\/https\/open\.test\/a\.tgz"/);
      const body = large.answer.slice(large.answer.indexOf('\r\n\r\n') + 4);
      assert.equal(JSON.parse(body).dist.tarball, 'https://open.test/a.tgz');
      assert.equal(JSON.parse(body).readme.length, 2_000_000);
    });
    await check('a site that does not allow it is named, and nothing else', async () => {
      const { answer, events } = await ask('/http/closed.test/hello');
      assert.match(answer, /^HTTP\/1\.1 502 [^]*closed\.test does not let web pages read this\. Turn on cauldron-bridge to reach it\./);
      assert.deepEqual(events, [{ kind: 'site-refuses', host: 'closed.test' }]);
    });
    await check('a site that is not there is another error', async () => {
      const { answer, events } = await ask('/http/missing.invalid/');
      assert.match(answer, /^HTTP\/1\.1 502 [^]*could not reach/);
      assert.deepEqual(events, []);
    });
    await check('addresses in the local network are refused', async () => {
      for (const address of ['127.0.0.1', '192.168.1.1', '10.0.0.1:8080', '[::1]', 'localhost', '169.254.169.254']) {
        assert.match((await ask(`/http/${address}/`)).answer, /^HTTP\/1\.1 403 /, address);
      }
    });
    await check('a redirect does not lead into the local network', async () => {
      for (const method of ['GET', 'POST']) {
        assert.match((await ask('/http/open.test/inside', { method })).answer, /^HTTP\/1\.1 502 /, method);
      }
      // `isReachable` follows redirects too.
      assert.match((await ask('/http/closed.test/inside')).answer, /^HTTP\/1\.1 502 /);
      assert.deepEqual(arrived, []);
    });
  }
} finally {
  await chrome.close();
  await server.close();
  sites.close();
  inside.close();
  rmSync(folder, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
