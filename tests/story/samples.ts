// A repository with several samples, whose Compose files use the same names: each is a project of its own, and nothing
// gets lost. Then commands next to what is running, such as a migration with `docker compose run`.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/samples.ts --out FOLDER
//
// It uses Chromium, our machine and our kernel.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { EnvironmentEvent } from '../../extension/api-client/src/index.ts';
import { engineOf, run } from './containers.ts';
import { serveRepository } from './repository.ts';
import { cacheFolder } from '../src/paths.ts';
import { inFront } from './story.ts';
import { questionAbout } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'samples') } } });
mkdirSync(options.out, { recursive: true });

const files = {
  'README.md': '# Samples\n',
  'postgres/compose.yaml': `services:
  db:
    image: postgres:17-alpine
    environment: { POSTGRES_PASSWORD: secret }
    volumes: ["data:/var/lib/postgresql/data"]
    # Over the network, because the image first has a server for itself that only listens on a socket.
    healthcheck: { test: ["CMD", "pg_isready", "-U", "postgres", "-h", "localhost"], interval: 1s, retries: 60 }
volumes:
  data:
`,
  'other/compose.yaml': `services:
  db:
    image: alpine:3.20.5
    command: sh -c "echo mine > /data/mine; exec sleep 100000"
    volumes: ["data:/data"]
    secrets: [word]
volumes:
  data:
secrets:
  word: { file: word.txt }
`,
  'other/word.txt': 'owl\n',
};
const place = mkdtempSync(join(tmpdir(), 'cauldron-samples-'));
for (const [path, text] of Object.entries(files)) {
  mkdirSync(join(place, path, '..'), { recursive: true });
  writeFileSync(join(place, path), text);
}
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const repository = await serveRepository(place, 'samples');
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
let code = 0;
try {
  const list = await until('the first page', async () => {
    for (const frame of page.frames()) if (await frame.$('input[role=combobox]').catch(() => null)) return frame;
  }, 30_000);
  await list.focus('input[role=combobox]');
  await page.keyboard.type(repository.address);
  await sleep(500);
  await page.keyboard.press('Enter');
  let engine = await until('the engine', () => engineOf(page).catch(() => undefined), 30_000);
  const names = async () => (await engine.docker.containers.list()).flatMap(({ Names }) => Names ?? []).map((name) => name.slice(1)).sort();
  await until('the project', async () => (await names()).includes('samples-dev'), 240_000);
  // As a person has it in the terminal: with the variables of the container, and with the folder.
  const inside = (folder: string, command: string) => run(engine, 'samples-dev', `cd /workspaces/samples/${folder} && ${command}`);
  await until('the program docker', () => inside('.', 'docker version').then(() => true, () => false), 60_000);
  await inside('postgres', 'docker compose up -d --wait');
  const ask = (question: string) => inside('postgres', `docker compose exec -T db psql -U postgres -tAc "${question}"`);
  await ask('create table books (name text)');
  await ask("insert into books values ('Dune')");
  say(`the first sample runs: ${(await names()).join(', ')}`);

  await inside('other', 'docker compose up -d');
  const all = await names();
  if (all.join() !== 'other-db-1,postgres-db-1,samples-dev') throw new Error(`There are other containers: ${all.join(', ')}`);
  await inside('postgres', 'docker compose restart db && docker compose up -d --wait');
  const books = (await ask('select name from books')).trim();
  if (books !== 'Dune') throw new Error(`The data of the first sample is gone: ${books}`);
  say(`the second one has its own containers, and the first one still has its data: ${all.join(', ')}`);

  for (const more of ['', '--no-deps ']) {
    const before = performance.now();
    const answer = await inside('postgres', `docker compose run --rm ${more}-e PGPASSWORD=secret db psql -h db -U postgres -tAc "select name from books" < /dev/null`);
    if (!answer.split(/\r?\n/).includes('Dune')) throw new Error(`docker compose run ${more}does not find the database:\n${answer}`);
    say(`docker compose run ${more}finds the running database by its name, in ${Math.round(performance.now() - before)} ms`);
  }
  // Everything stops and starts together, and the window has nothing to complain about.
  await until('the project to open', () => new URL(page.url()).searchParams.get('project') === 'samples', 60_000);
  // It loads again when the project stops, and when it starts.
  let project = await inFront(page);
  const toasts = () => project.view.$$eval('.notification-toast', (all) => all.map((one) => (one as HTMLElement).innerText.replace(/\s+/g, ' ')));
  const typed = async (text: string) => {
    await project.typeInTerminal(`clear; ${text}; echo "ended with $?"\r`);
    await until(`the end of "${text}"`, async () => /^ended with 0$/m.test(await project.terminal()), 30_000);
    return project.terminal();
  };
  await typed('hostname');

  // The page of the project has a group for each sample, and one stops without the other.
  const rows = await until('the page of the project', async () => {
    for (const view of page.frames()) if (await view.$('[aria-label="Containers of samples"]').catch(() => null)) return view;
  }, 30_000);
  const groups = () => rows.$$eval('[aria-label="Containers of samples"] [role=rowgroup]', (all) => all.map((group) => [group.getAttribute('aria-label'), ...[...group.querySelectorAll('[role=row]')].map((row) => row.children[1]!.textContent)].join(' ')).join(', '));
  await until('the groups', async () => (await groups()) === 'other other db, postgres postgres db', 10_000).catch(async (error) => {
    throw new Error(`${error}: ${await groups()}`);
  });
  const file = await rows.$eval('[aria-label="other"][role=rowgroup] [role=row] button', (button) => button.textContent);
  if (file !== 'other/compose.yaml') throw new Error(`The file of the group is ${file}`);
  await page.screenshot({ path: join(options.out, 'groups.png') });
  /** Its button is only there while somebody points to the row. */
  const press = async (label: string) => {
    await (await rows.waitForSelector('[aria-label="postgres"][role=rowgroup] [role=row]'))!.hover();
    await (await rows.waitForSelector(`button[aria-label="${label}"]:not([disabled])`, { timeout: 20_000 }))!.click();
  };
  await press('Stop postgres');
  await until('only this sample to stop', async () => (await names()).join() === 'other-db-1,samples-dev', 30_000);
  await press('Start postgres');
  await until('the sample to run again', async () => (await names()).join() === all.join(), 30_000);
  say('the page has a group for each sample, and one stops and starts without the other');

  // The command on the page of a container makes the same one again, with the one file that is its secret.
  await project.command('cauldron.show', { view: 'container', params: { container: (await engine.docker.containers.inspect('other-db-1')).Id, tab: 'configuration' } });
  const again = await until('the command', async () => {
    for (const view of page.frames()) {
      const [text] = await view.$$eval('pre', (all) => all.map((one) => one.textContent ?? '').filter((text) => text.startsWith('cauldron run'))).catch(() => []);
      if (text) return text;
    }
  }, 20_000);
  await page.screenshot({ path: join(options.out, 'again.png') });
  await inside('.', again.replace('other-db-1', 'again'));
  const word = (await inside('.', 'docker exec again cat /run/secrets/word')).trim();
  if (word !== 'owl') throw new Error(`The secret is "${word}" with this command:\n${again}`);
  await inside('.', 'docker rm --force again');
  say('the command of "docker run" gives the new container the same secret file');

  // A program with a screen of its own, like an editor.
  await project.typeInTerminal(`clear; printf '\\033[?1049h'; sleep 1000\r`);
  await sleep(1000);
  await engine.cauldron.environments.stop('samples').then(drain);
  await until('everything to stop', async () => (await names()).length === 0);
  const inSidebar = async (text: string, where = '.part.sidebar') => {
    project = await inFront(page);
    return (await project.text(where)).includes(text);
  };
  await until('the window to say that it is off', () => inSidebar('Stopped.').catch(() => false), 20_000);
  await sleep(3000);
  if ((await toasts()).length) throw new Error(`Stop shows errors: ${await toasts()}`);
  if ((await names()).length) throw new Error(`The window has started them: ${await names()}`);
  await page.screenshot({ path: join(options.out, 'stopped.png') });
  await engine.cauldron.environments.open('samples').then(drain);
  if ((await names()).join() !== all.join()) throw new Error(`Only these run again: ${(await names()).join(', ')}`);
  await until('the database', () => ask('select 1').then(() => true, () => false), 60_000);
  await until('its files', () => inSidebar('postgres', '.explorer-folders-view .label-name').catch(() => false), 30_000);
  say('stop ends all containers and what is in the window without an error, and start brings all of them back, with a new shell');
  await typed('hostname');

  const before = (await engine.docker.containers.inspect('samples-dev')).Id;
  await engine.cauldron.files.write({ container: 'samples-dev' }, '/workspaces/samples/.devcontainer.json', new TextEncoder().encode('{\n  // As for VS Code.\n  "image": "python:3.13-slim",\n  "containerEnv": { "TEAM": "owls" },\n  "postCreateCommand": "echo made > /tmp/made",\n}\n'));
  await project.typeInTerminal('clear; echo one; echo two\r');
  await sleep(1000);
  await engine.cauldron.environments.rebuild('samples').then(drain);
  if ((await engine.docker.containers.inspect('samples-dev')).Id === before) throw new Error('It is still the same container');
  await sleep(4000);
  await page.screenshot({ path: join(options.out, 'rebuilt.png') });
  // What was there stays above the new shell.
  if (!/^one\ntwo\n.*[#$] *\n.*[#$]$/.test(await project.terminal())) throw new Error(`The terminal is in disorder:\n${await project.terminal()}`);
  if ((await toasts()).length) throw new Error(`Rebuild shows errors: ${await toasts()}`);
  const answer = await typed('python3 --version; echo $TEAM; cat /tmp/made');
  if (!/Python 3\.13[^]*owls[^]*made/.test(answer)) throw new Error(`It is not what devcontainer.json says:\n${answer}`);
  await typed('echo new > /workspaces/samples/seen.txt');
  await until('the new file in the explorer', () => project.view.$$eval('.explorer-folders-view .label-name', (all) => all.some((one) => one.textContent === 'seen.txt')), 10_000);
  say('after a rebuild, the container is the one of devcontainer.json, and the same terminal and the explorer are in it');

  const end = await inside('other', 'docker compose down -v 2>&1');
  if ((await ask('select name from books')).trim() !== 'Dune') throw new Error(`The data of the first sample is gone:\n${end}`);
  say('the end of the second one leaves the first one alone');

  // One of the samples is a project of its own, from the address of its folder.
  const { name } = await made(await engine.cauldron.environments.create({ from: { git: `${repository.address}/-/tree/main/other` } }));
  if (name !== 'other') throw new Error(`The project of the folder is called ${name}`);
  const address = new URL(page.url());
  address.searchParams.set('project', name);
  await page.goto(address.href);
  engine = await until('the engine', () => engineOf(page).catch(() => undefined), 30_000);
  const window = await inFront(page);
  await window.typeInTerminal('clear; pwd; git status --short --branch; echo "ended with $?"\r');
  await until('the answer', async () => /^ended with 0$/m.test(await window.terminal()), 30_000);
  if (!/\/workspaces\/samples\/other[^]*## main/.test(await window.terminal())) throw new Error(`It is somewhere else:\n${await window.terminal()}`);
  await until('the branch', async () => /main/.test(await window.text('.statusbar')), 20_000);
  await page.screenshot({ path: join(options.out, 'folder.png') });
  say('the address of a folder opens a project in this folder, with its repository');

  // The question before a removal counts what somebody has started in the terminals, and all of it goes.
  void window.command('cauldron.removeEnvironment', 'samples');
  const { text: question, answer: reply } = await questionAbout(page, 'samples');
  if (!question.includes('Also removes the containers of postgres.')) throw new Error(`The question is: ${question}`);
  await page.screenshot({ path: join(options.out, 'remove.png') });
  await reply('Remove');
  await until('the end of the project', async () => !(await engine.cauldron.environments.list()).some(({ name }) => name === 'samples'), 60_000);
  const left = [...(await engine.docker.volumes.list()).map(({ Name }) => Name), ...(await engine.docker.networks.list()).map(({ Name }) => Name), ...(await names())];
  if (left.some((name) => /samples|postgres/.test(name))) throw new Error(`This is left: ${left.join(', ')}`);
  say('the question before a removal counts them, and nothing of them is left');
} catch (error) {
  code = 1;
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
rmSync(place, { recursive: true, force: true });
process.exit(code);

/** Waits until an operation has ended, and fails if it has. */
async function drain(events: ReadableStream<EnvironmentEvent>): Promise<void> {
  for await (const event of events) if (event.type === 'end' && event.error) throw new Error(event.error);
}

/** The project, when its container runs. */
async function made(events: ReadableStream<EnvironmentEvent>): Promise<{ name: string }> {
  let found: { name: string } | undefined;
  for await (const event of events) {
    if (event.type === 'environment') found = event.environment;
    if (event.type === 'end' && event.error) throw new Error(event.error);
  }
  if (!found) throw new Error('Nothing was made');
  return found;
}
