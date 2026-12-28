/**
 * Takes the pictures in `screenshots/` with the stand-in for the machine:
 *
 *   node scripts/screenshots.ts [names of pictures] [--to FOLDER]
 *
 * Without names, it takes all of them. The engine has to be built (npm run build in core/).
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { chromium, type BrowserContext, type FrameLocator, type Page } from '@playwright/test';
import type { CauldronClient, DockerClient } from '../../extension/api-client/src/index.ts';
import { prepareProfile } from '../../tools/profile.ts';
import type { ViewName, ViewParams } from '../src/protocol.ts';
import type { Pc } from '../src/simulation/pc.ts';
import serve from '../test/serve.ts';
import { Workbench } from '../test/workbench.ts';

declare const cauldron: CauldronClient;
declare const docker: DockerClient;
declare const person: CauldronClient;
declare const pc: Pc;

interface Picture<Name extends ViewName = ViewName> {
  view: Name;
  params?: ViewParams[Name];
  /** The service groups to start. An empty string also skips preloaded images. */
  run?: string;
  /** Add simulated history to Rewind. */
  story?: boolean;
  theme?: string;
  size?: [width: number, height: number];
  /** What to do before the picture, and what to wait for. */
  before?: (view: FrameLocator, page: Page) => Promise<unknown>;
  /** Until everything has moved to its place, in milliseconds. */
  settle?: number;
}

const picture = <Name extends ViewName>(view: Name, more: Omit<Picture<Name>, 'view'> = {}): Picture => ({ view, ...more }) as Picture;
const text = (text: string | RegExp) => (view: FrameLocator) => view.getByText(text).first().waitFor();

/** A container that asks for what it cannot reach. */
const refuse = (_: FrameLocator, page: Page) =>
  page.evaluate(async () => {
    for await (const _ of await docker.images.pull('alpine'));
    const script = 'for i in 1 2 3 4 5 6 7; do wget -q -O - http://client:9000; wget -q -O - https://api.example.com:443; wget -q -O /dev/null http://example.com; sleep 1; done';
    const { Id } = await docker.containers.create({ name: 'mailer', Image: 'alpine', Cmd: ['sh', '-c', script], NetworkingConfig: { EndpointsConfig: { stack_front: {} } } });
    await docker.containers.start(Id);
  });

/** Traffic in both directions through the simulated bridge. */
const connect = async (view: FrameLocator, page: Page) => {
  await view.getByRole('button', { name: 'Turn On' }).click();
  await page.evaluate(() => pc.startBridge());
  await view.getByRole('row', { name: /localhost:8081/ }).waitFor();
  await page.evaluate(async () => {
    const { Id } = await docker.containers.create({ name: 'mailer', Image: 'alpine', Cmd: ['sh', '-c', 'for i in 1 2 3 4 5; do wget -q -O /dev/null http://example.com; sleep 1; done'] });
    await docker.containers.start(Id);
    const response = await pc.visit(8081);
    if (!response.includes('Welcome to nginx!')) throw new Error('Unexpected response on port 8081.');
  });
};

/** A project whose programs may not use Docker any more. */
const takeBack = async (view: FrameLocator, page: Page) => {
  await page.evaluate(async () => {
    for await (const _ of await cauldron.environments.create({ from: { git: 'https://github.com/acme/shop' } }));
  });
  await view.getByRole('radiogroup', { name: 'Use Docker' }).getByRole('radio', { name: 'Never' }).click({ timeout: 20_000 });
  await view.getByText('Still running').waitFor();
};

/** Invented logins, variables and files, and one line that is open. */
const keepSome = async (view: FrameLocator, page: Page) => {
  await page.evaluate(async () => {
    const { logins, files } = person;
    const project = async (name: string) => {
      await docker.volumes.create({ Name: name });
      for await (const _ of await person.environments.create({ from: { volume: name }, filesOnly: true }));
      return (await person.access.get(name)).project;
    };
    const [shop, blog] = [await project('shop'), await project('blog')];
    const git = await logins.add({ kind: 'git', site: 'git.test', name: 'ada', secret: 'invented' });
    await logins.allow(git.id, shop, { at: 'git.test/acme/shop', mayWrite: true });
    await logins.allow(git.id, blog, { at: 'git.test/ada/blog' });
    await logins.add({ kind: 'registry', site: 'registry.test', name: 'ada', secret: 'invented' });
    const [key] = await logins.addVariables('STRIPE_KEY=invented');
    await logins.allow(key!.id, shop, { gives: true });
    await logins.add({ kind: 'variable', name: 'EDITOR', secret: 'vim', isPublic: true });
    for (const name of ['.aws/config', '.gitconfig', '.npmrc']) {
      if (name.includes('/')) await files.createFolder({ host: true }, '/root/.aws');
      await files.write({ host: true }, `/root/${name}`, new TextEncoder().encode('invented'));
    }
  });
  await view.getByRole('button', { name: 'git.test' }).click();
};

const PICTURES: Record<string, Picture> = {
  'first-page': picture('containers', { run: '', size: [1200, 900] }),
  'compose-examples': picture('containers', {
    run: '',
    before: async (view) => {
      await view.getByRole('button', { name: 'Examples', exact: true }).click();
      await view.getByRole('list', { name: 'Compose examples' }).waitFor();
    },
  }),
  'containers': picture('containers', { run: 'stack,http', settle: 4000 }),
  'live-network': picture('map', { run: 'stack,http', size: [1440, 860], settle: 5000 }),
  'live-network-light': picture('map', { run: 'stack,http', theme: 'light-2026', size: [1440, 860], settle: 5000 }),
  'live-network-refused': picture('map', { before: refuse, settle: 6000 }),
  'live-network-narrow': picture('map', { run: 'stack,http', size: [420, 760], settle: 5000 }),
  'logs': picture('container', { params: { container: 'stack-db-1' }, before: text(/database system is ready/) }),
  'processes': picture('container', { params: { container: 'stack-web-1', tab: 'processes' }, before: text(/nginx: worker process/) }),
  'statistics': picture('container', { params: { container: 'stack-db-1', tab: 'statistics' }, settle: 20_000 }),
  'configuration': picture('container', { params: { container: 'stack-db-1', tab: 'configuration' } }),
  'pull': picture('pull', { params: { image: 'postgres:17-alpine' }, run: '', settle: 3500 }),
  'image': picture('image', { params: { image: 'postgres:17-alpine' } }),
  'run': picture('run', { params: { image: 'postgres:17-alpine' }, settle: 1500 }),
  'preview': picture('preview', { params: { address: 'http://localhost:8081/' }, before: (view) => view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' }).waitFor() }),
  'volume': picture('volume', { params: { volume: 'stack_data' } }),
  'access': picture('access', { params: { project: 'shop' }, run: 'none', size: [1100, 640], before: takeBack }),
  'logins': picture('logins', { run: 'none', size: [1100, 720], before: keepSome, settle: 3500 }),
  'logins-light': picture('logins', { run: 'none', theme: 'light-2026', size: [560, 900], before: keepSome, settle: 3500 }),
  'access-light': picture('access', { params: { project: 'shop' }, run: 'none', theme: 'light-2026', size: [640, 760], before: takeBack }),
  'network': picture('network', { params: { network: 'stack_back' } }),
  'rewind': picture('timeline', { story: true, settle: 2500 }),
  'bridge': picture('bridge', { size: [900, 420], before: connect, settle: 4000 }),
};

const { values, positionals } = parseArgs({ allowPositionals: true, options: { to: { type: 'string', default: join(import.meta.dirname, '../screenshots') } } });
const unknown = positionals.filter((name) => !(name in PICTURES));
if (unknown.length) throw new Error(`There is no picture ${unknown.join(', ')}. There are: ${Object.keys(PICTURES).join(', ')}`);

const stop = await serve();
const profile = await mkdtemp(join(tmpdir(), 'cauldron-pictures-'));
await mkdir(values.to, { recursive: true });
const context = await chromium.launchPersistentContext(await prepareProfile(profile, process.env.CAULDRON_CHROME), { executablePath: process.env.CAULDRON_CHROME, deviceScaleFactor: 2 });
try {
  for (const name of positionals.length ? positionals : Object.keys(PICTURES)) await take(context, name, PICTURES[name]!);
} finally {
  await context.close();
  await rm(profile, { recursive: true, force: true });
  await stop();
}

async function take(context: BrowserContext, name: string, { view, params = {}, run, story, theme, size: [width, height] = [1200, 760], before, settle = 1000 }: Picture): Promise<void> {
  const page = await context.newPage();
  page.on('pageerror', ({ message }) => console.error(`${name}: ${message}`));
  const frame = await new Workbench(page).open(view, params, { run, story, theme, size: { width, height } });
  await before?.(frame, page);
  await page.waitForTimeout(settle);
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });
  await page.waitForTimeout(300);
  const { data } = await session.send('Page.captureScreenshot', { format: 'webp', quality: 90 });
  const bytes = Buffer.from(data, 'base64');
  await writeFile(join(values.to, `${name}.webp`), bytes);
  console.log(`${name}.webp  ${Math.round(bytes.length / 1000)} KB`);
  await page.close();
}
