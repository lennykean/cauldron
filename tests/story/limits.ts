// Two projects next to each other: what Docker's own client can reach from the terminal of one of them.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/limits.ts
//
// It uses Chromium, our machine and our kernel, and the programs `docker` and `docker compose` as they
// are in the image `docker:cli`.
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import type { EnvironmentEvent } from '../../extension/api-client/src/index.ts';
import { begin, engineOf, run, start } from './containers.ts';

const IMAGE = 'docker:28-cli';
const SOCKET = '/var/run/docker.sock:/var/run/docker.sock';
const OWN = `dev: { image: '${IMAGE}' }\n`;
const COMPOSE = `
services:
  db: { image: 'busybox:1.36.1-uclibc', command: sleep 1000000, init: true, volumes: ['data:/data'] }
volumes: { data: }
`;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
let code = 0;
/** One line for each thing that has to be true. */
function check(what: string, is: unknown, wanted: unknown): void {
  const isRight = JSON.stringify(is) === JSON.stringify(wanted);
  if (!isRight) code = 1;
  say(`${isRight ? 'ok   ' : 'WRONG'} ${what}: ${JSON.stringify(is)}${isRight ? '' : `, and not ${JSON.stringify(wanted)}`}`);
}

const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
try {
  const engine = await engineOf(editor.page);
  const { docker, cauldron } = engine;
  const names = async () => (await docker.containers.list({ all: true })).map(({ Names }) => Names![0]!.slice(1)).sort();
  /** What somebody sees who types this into the terminal of an environment. */
  const type = async (name: string, command: string) => {
    const program = await begin(engine, `${name}-dev`, command);
    const code = await program.ended;
    return { code, lines: program.output.trim().split('\n').filter(Boolean).sort() };
  };

  for (const name of ['blog', 'shop']) {
    await docker.volumes.create({ Name: name });
    await cauldron.files.write({ volume: name }, '/compose.yaml', Buffer.from(COMPOSE));
    await cauldron.files.write({ volume: name }, '/.cauldron', Buffer.from(OWN));
    await done(await cauldron.environments.create({ from: { volume: name } }));
    say(`${name} runs`);
  }
  // As Cauldron made them before environments were projects.
  await docker.volumes.create({ Name: 'old' });
  await start(engine, 'old-dev', {
    Image: IMAGE,
    Cmd: ['sleep', '1000000'],
    Labels: { 'cauldron.environment': 'old', 'cauldron.environment.folder': '/workspaces/old' },
    HostConfig: { Init: true, Binds: ['old:/workspaces/old', SOCKET] },
  });
  const { Id } = await docker.containers.inspect('old-dev');

  const all = ['blog-db-1', 'blog-dev', 'old-dev', 'shop-db-1', 'shop-dev'];
  check('the person sees', await names(), all);
  const ps = "docker ps -a --format '{{.Names}}'";
  check('docker ps in shop', (await type('shop', ps)).lines, ['shop-db-1', 'shop-dev']);
  check('docker volume ls in shop', (await type('shop', 'docker volume ls -q')).lines, ['shop', 'shop_data']);
  const removal = await type('shop', 'docker rm -f blog-dev blog-db-1; docker stop blog-db-1');
  check('docker rm and stop for blog', [removal.code, removal.lines.every((line) => line.includes('No such container'))], [1, true]);
  say(`      it says: ${removal.lines[0]}`);
  const steal = await type('shop', 'docker run --rm -v blog:/blog busybox:1.36.1-uclibc ls /blog');
  check('docker run with the files of blog fails', steal.code !== 0, true);
  say(`      it says: ${steal.lines.join(' ')}`);
  const itself = await type('shop', 'docker rm -f shop-dev');
  check('docker rm for the environment itself fails', itself.code !== 0, true);
  say(`      it says: ${itself.lines.join(' ')}`);

  const up = await type('shop', 'docker compose up -d --force-recreate && docker compose ps --services && docker run -d --name by-hand busybox:1.36.1-uclibc sleep 1000');
  check('docker compose up and docker run in shop', up.code, 0);
  if (up.code) say(up.lines.join('\n'));
  check('docker ps in shop', (await type('shop', ps)).lines, ['by-hand', 'shop-db-1', 'shop-dev']);
  check('docker ps in blog', (await type('blog', ps)).lines, ['blog-db-1', 'blog-dev']);
  check('the person sees', await names(), ['blog-db-1', 'blog-dev', 'by-hand', 'old-dev', 'shop-db-1', 'shop-dev']);

  await done(await cauldron.environments.open('old'));
  check('the old one opens with the same container', (await docker.containers.inspect('old-dev')).Id === Id, true);
  check('docker ps in the old one', (await type('old', ps)).lines, ['old-dev']);
  check('it still works', (await run(engine, 'old-dev', 'touch /workspaces/old/new && ls /workspaces/old')).trim(), 'new');

  await done(await cauldron.environments.rm('shop', { volumes: true }));
  check('without shop, the person sees', await names(), ['blog-db-1', 'blog-dev', 'old-dev']);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function done(events: ReadableStream<EnvironmentEvent>): Promise<void> {
  for await (const event of events) {
    if (event.type === 'end' && event.code) throw new Error(event.error ?? `ended with ${event.code}`);
  }
}
