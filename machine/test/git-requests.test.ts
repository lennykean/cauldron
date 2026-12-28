// Git's requests with a login that Git never sees. The containers are played by StubGossamer, the engine by a
// function, and Git and its server are the real ones.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { canServe, git, startGitServer, type GitServer, type GitServerOptions } from '../../server/test/git-server.ts';
import { temporaryFolder } from '../../server/test/helpers.ts';
import { TYPE, readReply, writeQuery } from '../src/dns-message.ts';
import { GitRequests, type Login, NoLogin, type SignIn } from '../src/git-requests.ts';
import { NodeGitServers } from '../src/git-servers-node.ts';
import type { Connection } from '../src/gossamer.ts';
import { SCRY_ADDRESS } from '../src/placeholders.ts';
import { createConnection, StubGossamer } from '../src/gossamer-stub.ts';
import { Gateway } from '../src/outside.ts';
import { addToolSettings } from '../src/tool-settings.ts';
import { HostSockets } from '../src/way-out-node.ts';

const skip = canServe ? false : 'Git has no http-backend here';
const TOKEN = 'token-1';
const ADA: Login = { id: 'ada-1', account: 'ada', secret: TOKEN };

interface World {
  github: GitServer;
  /** Runs Git as a program in the container. */
  git(args: string[], options?: { in?: string; env?: string[] }): Promise<string>;
  /** Another program there connects to port 80 of GitHub. */
  connect(): Promise<Connection>;
  /** What the engine was asked for. */
  asked: SignIn[];
  /** Everything that Git has sent out of the container. */
  sent: () => string;
  folder: string;
}

/** A container `shop` with Git in it, and GitHub with a private repository. There is no way to the real one. */
async function world(t: TestContext, signIn: (request: SignIn, signal: AbortSignal) => Promise<Login>, { scry = false, ...options }: Partial<GitServerOptions> & { scry?: boolean } = {}): Promise<World> {
  const github = await startGitServer({ folder: await temporaryFolder(t), accounts: { ada: TOKEN }, ...options });
  t.after(() => github.close());
  await github.create('acme/shop.git');
  const servers = new NodeGitServers({ sockets: new HostSockets(), servers: { 'github.com': github.origin } });
  const asked: SignIn[] = [];
  const requests = new GitRequests({
    send: (request) => servers.send(request),
    signIn: (request, signal) => {
      asked.push(request);
      return signIn(request, signal);
    },
    programOf: (container) => (container === 'shop' ? 41 : 0),
  });
  requests.use('shop', ['github.com']);
  requests.use('shop', ['git.example.com']);
  const gossamer = new StubGossamer();
  gossamer.addContainer('shop', [{ network: 'app', address: '172.18.0.2', prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: ['shop'] }]);
  const gateway = new Gateway(gossamer, { git: requests });
  gossamer.outside = gateway;
  gossamer.remember('shop', 'github.com', '140.82.112.3');
  // Git runs on this PC. As its proxy, this is the way into the container's network.
  let sent = '';
  const connect = () => gossamer.program('shop').connect(scry ? SCRY_ADDRESS : '140.82.112.3', 80);
  const way = net.createServer(async (socket) => {
    const { readable, writable } = await connect();
    const writer = writable.getWriter();
    socket.on('data', (data) => {
      // To a proxy, Git says the whole address. To Scry, Cauldron's own Git says only the path.
      const text = data.toString('latin1').replace('http://github.com/', scry ? '/http/github.com:80/' : '/');
      sent += text;
      void writer.write(Buffer.from(text, 'latin1')).catch(() => {});
    });
    socket.on('close', () => void writer.close().catch(() => {}));
    socket.on('error', () => {});
    for await (const piece of readable) socket.write(piece);
    socket.end();
  });
  await new Promise<void>((resolve) => way.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    way.close();
    servers.close();
    gateway.close();
  });
  const proxy = `http://127.0.0.1:${(way.address() as AddressInfo).port}`;
  const folder = await temporaryFolder(t);
  return {
    github,
    asked,
    folder,
    connect,
    sent: () => sent,
    git: (args, { in: where = folder, env = [] } = {}) => {
      const all = addToolSettings(env, { place: 'page', bridge: true, gitHosts: ['github.com'] });
      return git(where, args, { ...Object.fromEntries(all.map((entry) => entry.split(/=(.*)/s))), http_proxy: proxy });
    },
  };
}

const SHOP = 'https://github.com/acme/shop.git';

test('clone and push with a login that Git never sees', { skip }, async (t) => {
  const { git, github, asked, sent, folder } = await world(t, async () => ADA);
  await git(['clone', '--quiet', SHOP]);
  const shop = path.join(folder, 'shop');
  assert.equal((await git(['config', 'remote.origin.url'], { in: shop })).trim(), SHOP);
  for (let i = 0; i < 40; i++) await writeFile(path.join(shop, `data-${i}`), crypto.getRandomValues(new Uint8Array(65536)));
  await git(['add', '.'], { in: shop });
  await git(['commit', '--quiet', '-m', 'Large'], { in: shop });
  await git(['push', '--quiet', 'origin', 'HEAD:main'], { in: shop });
  assert.equal(await github.log('acme/shop.git'), 'Large\n');

  const loud = asked.filter(({ isSilent }) => !isSilent);
  const wants = { container: 'shop', pid: 41, address: SHOP, realm: 'GitHub', refused: null, isSilent: false };
  assert.deepEqual(loud, [{ ...wants, write: false }, { ...wants, write: true }], 'one question for each');
  assert.match(sent(), /git-receive-pack/);
  assert.doesNotMatch(sent(), /authorization/i);
  assert.equal(await git(['ls-remote', SHOP]).then((text) => text.includes('refs/heads/main')), true);
});

test("Cauldron's own Git takes the way through Scry while the bridge is off", { skip }, async (t) => {
  const { git, asked, sent, folder } = await world(t, async () => ADA, { scry: true });
  await git(['clone', '--quiet', SHOP]);
  const shop = path.join(folder, 'shop');
  await git(['commit', '--quiet', '--allow-empty', '-m', 'Empty'], { in: shop });
  await git(['push', '--quiet', 'origin', 'HEAD:main'], { in: shop });
  assert.match(sent(), /GET \/http\/github\.com:80\/acme\/shop\.git/);
  assert.doesNotMatch(sent(), /authorization/i);
  assert.deepEqual(asked.filter(({ isSilent }) => !isSilent).map(({ address, write }) => [address, write]), [[SHOP, false], [SHOP, true]]);
});

test('a public repository needs no login', { skip }, async (t) => {
  const { git, asked } = await world(t, async () => ADA, { isPublic: true });
  await git(['clone', '--quiet', SHOP]);
  assert.deepEqual(asked, []);
});

test('Git shows why it gets no login', { skip }, async (t) => {
  const { git, github } = await world(t, async () => {
    throw new NoLogin('You have not allowed the GitHub login for shop.', true);
  });
  await assert.rejects(git(['clone', SHOP]), /remote: You have not allowed the GitHub login for shop\.\n.*403/s);
  assert.ok(github.requests.every((request) => request.endsWith(' nobody')));
});

test('if nobody can be asked, Git goes on as always', { skip }, async (t) => {
  const { git, asked } = await world(t, async () => {
    throw new NoLogin('Nobody could be asked for the GitHub login: no window of Cauldron is open.', false);
  });
  await assert.rejects(git(['clone', SHOP]), /could not read Username for 'http:\/\/github\.com'/);
  // Now Git's own helper has a login, and it passes.
  asked.length = 0;
  await git(['-c', `credential.helper=!echo username=ada; echo password=${TOKEN}; :`, 'clone', '--quiet', SHOP]);
  assert.equal(asked.length, 1, 'nobody is asked again as soon as Git has a login');
});

test('an address with a name in it goes the usual way', { skip }, async (t) => {
  const { git, asked, github } = await world(t, async () => ADA);
  // Git compares the beginning of addresses. The usual way is closed for tests: this must never reach GitHub.
  await assert.rejects(git(['clone', SHOP.replace('//', '//ada:made-up@')]), /transport 'https' not allowed/);
  assert.deepEqual([...asked, ...github.requests], []);
});

test('nobody is asked for a program that wants no questions', { skip }, async (t) => {
  const { git, asked } = await world(t, async () => {
    throw new NoLogin('No', false);
  });
  await assert.rejects(git(['clone', SHOP], { env: ['GCM_INTERACTIVE=never'] }));
  assert.deepEqual(asked.map(({ isSilent }) => isSilent), [true]);
});

test('a login that the server refuses is replaced', { skip }, async (t) => {
  let login: Login = { ...ADA, id: 'old', secret: 'expired' };
  const { git, asked } = await world(t, async ({ refused }) => {
    if (refused === login.id) login = ADA;
    return login;
  });
  await git(['clone', '--quiet', SHOP]);
  assert.deepEqual(asked.filter(({ isSilent }) => !isSilent).map(({ refused }) => refused), [null, 'old']);
});

test('the question goes away with the program', { skip }, async (t) => {
  const waiting = Promise.withResolvers<AbortSignal>();
  const { connect } = await world(t, (_, signal) => {
    waiting.resolve(signal);
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const program = await connect();
  const writer = program.writable.getWriter();
  await writer.write(new TextEncoder().encode('GET /acme/shop.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: github.com\r\n\r\n'));
  const signal = await waiting.promise;
  assert.equal(signal.aborted, false);
  const gone = new Promise((resolve) => signal.addEventListener('abort', resolve));
  await writer.close();
  await gone;
});

test('programs find these servers although no name server knows them', async (t) => {
  const requests = new GitRequests({ send: () => assert.fail(), signIn: () => assert.fail() });
  requests.use('shop', ['git.acme.internal:3000']);
  const gossamer = new StubGossamer();
  const at = (address: string, name: string) => [{ network: 'app', address, prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: [name] }];
  gossamer.addContainer('shop', at('172.18.0.2', 'shop'));
  gossamer.addContainer('db', at('172.18.0.3', 'db'));
  const gateway = new Gateway(gossamer, { git: requests });
  gossamer.outside = gateway;
  t.after(() => gateway.close());
  const finds = async (container: string, name: string) =>
    readReply(await gossamer.program(container).query('127.0.0.11', 53, writeQuery(name, TYPE.A, { id: 7 }))).records.length;
  assert.equal(await finds('shop', 'Git.acme.internal'), 1);
  assert.equal(await finds('shop', 'www.acme.internal'), 0);
  assert.equal(await finds('db', 'git.acme.internal'), 0);
});

test('other programs notice nothing of it', async () => {
  const requests = new GitRequests({ send: () => assert.fail(), signIn: () => assert.fail() });
  requests.use('shop', ['github.com', 'git.example.com:3000']);
  assert.equal(requests.serverAt('shop', 'GitHub.com', 80), 'github.com');
  assert.equal(requests.serverAt('shop', 'git.example.com', 3000), 'git.example.com:3000');
  for (const [container, name, port] of [['shop', 'github.com', 443], ['shop', 'gitlab.com', 80], ['shop', 'git.example.com', 80], ['db', 'github.com', 80]] as const) {
    assert.equal(requests.serverAt(container, name, port), null);
  }
  const text = 'GET /robots.txt HTTP/1.1\r\nHost: github.com\r\n\r\n';
  const [here, there] = createConnection({ address: '172.18.0.2', port: 1 }, { address: '140.82.112.3', port: 80 });
  const writer = there.writable.getWriter();
  const said = (async () => {
    for (const letter of text) await writer.write(new TextEncoder().encode(letter));
    await writer.close();
  })();
  const back = await requests.take({ container: 'shop', from: { address: '172.18.0.2', port: 1 } }, 'github.com', here);
  assert.equal(await new Response(back!.readable as never).text(), text);
  await said;
});
