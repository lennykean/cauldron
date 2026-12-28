// Builds the page, serves it, and builds it again when something changes: `npm run dev`.
//
//   --stand-ins    without the machine: a few images without files, and a small shell. For work on the interface
//   --docker       shows the containers of a real Docker, through the development proxy
//   --port PORT    another port. The browser keeps settings and volumes for each one separately
//   --allow RANGE  lets containers reach a private address, such as 192.168.1.0/24, or 127.0.0.1 for this PC
//   --no-bridge    does not start cauldron-bridge. Containers then only reach the web
//   --no-build     serves what is there already
//   --open         opens it in the browser

import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge, NOT_BUILT } from '../../server/bridge.ts';
import { startServer } from '../../server/serve.ts';
import { buildExtensions } from '../../extension/build.ts';
import { buildMachine, buildPage, buildScripts, webDir } from './build.ts';

const { values } = parseArgs({
  allowNegative: true,
  options: {
    'stand-ins': { type: 'boolean' },
    docker: { type: 'boolean' },
    port: { type: 'string' },
    allow: { type: 'string', multiple: true },
    bridge: { type: 'boolean', default: true },
    build: { type: 'boolean', default: true },
    open: { type: 'boolean' },
  },
});

const machine = !values['stand-ins'] && !values.docker;
if (values.build) await buildPage({ machine });
const mirror = await findMirror();
const bridge = machine && values.bridge ? builtBridge() : undefined;
if (machine && values.bridge && !bridge) console.warn(NOT_BUILT);
const proxy = values.docker ? await startDocker() : undefined;
const { origin } = await startServer({
  folder: webDir,
  proxy,
  port: values.port === undefined ? undefined : Number(values.port),
  allow: values.allow,
  bridge,
  mirrors: mirror ? { 'docker.io': mirror } : undefined,
});
const address = `${origin}/${proxy ? `#${proxy}` : machine ? '' : '?stand-ins'}`;
console.log(`Cauldron is at ${address}`);
if (values.open) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [address], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();

/** The project's own copy of Docker Hub. tools/env.sh always names it, and tools/vm.sh starts it. */
async function findMirror(): Promise<string | undefined> {
  if (!process.env.CAULDRON_MIRROR) return undefined;
  const address = `http://${process.env.CAULDRON_MIRROR}`;
  return fetch(`${address}/v2/`).then(({ ok }) => (ok ? address : undefined), () => undefined);
}

async function startDocker(): Promise<string> {
  const { DockerConnection, startProxy } = await import('../../extension/dev-proxy/src/index.ts');
  const { address, token } = await startProxy({ docker: new DockerConnection() });
  return `${address}/#${token}`;
}

const root = join(import.meta.dirname, '../..');
const sources = {
  page: ['editor/web', 'core/web', 'core/dist/web', 'machine/src', 'extension/api-client/src', 'extension/shared/src'],
  machine: machine ? ['machine/src', 'kernel/build', 'cpu/dist', 'images/dist'] : [],
  'container-tools': ['extension/container-tools', 'extension/api-client/src', 'extension/shared/src', 'desktop/src'],
  git: ['extension/git', 'extension/api-client/src'],
  debugging: ['extension/debugging', 'extension/node-api/src', 'extension/api-client/src'],
  languages: ['extension/languages', 'extension/debugging/src/running', 'extension/api-client/src'],
  'js-debug': ['extension/js-debug', 'extension/debugging/src', 'extension/node-api/src', 'extension/api-client/src', 'debugger/js'],
};

/** Builds at most one at a time, and again if something changes meanwhile. */
function rebuild(what: keyof typeof sources, build: () => Promise<void>): void {
  let timer: NodeJS.Timeout | undefined;
  let last = Promise.resolve();
  const start = () => {
    last = last.then(build).then(
      () => console.log(`Built the ${what} again. Load the page again to see it.`),
      (error: Error) => console.error(error.message),
    );
  };
  for (const folder of sources[what]) {
    watch(join(root, folder), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(start, 200);
    });
  }
}
rebuild('page', () => buildScripts(webDir));
rebuild('machine', () => buildMachine(webDir));
for (const name of ['container-tools', 'git', 'debugging', 'js-debug', 'languages'] as const) rebuild(name, () => buildExtensions(join(webDir, 'extensions'), [name]));
