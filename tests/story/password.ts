// Cauldron makes up a password for a database, and somebody removes the project or the container. The data stays, and a
// database keeps its first password. Whoever uses the data again gets that one, and not a new one that opens nothing.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/password.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { listOn } from './list.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'password') } } });
const folder = join(options.out, 'diary');
mkdirSync(folder, { recursive: true });
const COMPOSE = `services:
  db:
    image: postgres:alpine
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes: ["data:/var/lib/postgresql"]
volumes:
  data:
`;
writeFileSync(join(folder, 'compose.yaml'), COMPOSE);
const place = mkdtempSync(join(tmpdir(), 'cauldron-password-'));
writeFileSync(join(place, 'compose.yaml'), COMPOSE);
const repository = await serveRepository(place, 'ledger');

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
const { viewOf, text, row, press, drop, choose } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const { docker, cauldron } = await engineOf(page);
let code = 0;
try {
  await inAProject();
  await inAContainer();
  await inTheForm();
  await inARepository();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
rmSync(place, { recursive: true, force: true });
process.exit(code);

async function inAProject(): Promise<void> {
  const list = await viewOf('containers');
  const field = 'input[aria-label="DB_PASSWORD"]';
  const open = async () => {
    await list.waitForSelector('[role="combobox"]', { timeout: 30_000 });
    await sleep(1000);
    await drop(folder);
    await press(list, 'Only Run…');
    await (await list.waitForSelector('input[aria-label="Name"]', { timeout: 30_000 }))!.click({ count: 3 });
    await page.keyboard.type('diary');
  };
  await open();
  const password = await list.$eval(field, (it) => (it as HTMLInputElement).value);
  assert.match(password, /^\w+-\w+-\w+-\d+$/);
  await page.keyboard.press('Enter');
  await until('diary to run', async () => /running for/.test(await row(list, 'diary')), 240_000);
  await writes('diary-db-1', password);
  await removes('diary');
  assert.deepEqual(await cauldron.keptPasswords(), { diary_data: { DB_PASSWORD: password } });

  await open();
  await text(list, 'password of the earlier data');
  assert.equal(await list.$eval(field, (it) => (it as HTMLInputElement).value), password);
  await picture('project-again');
  await press(list, 'Run');
  await until('diary to run', async () => /running for/.test(await row(list, 'diary')), 240_000);
  await reads('diary-db-1', password);
  say('a project opens its earlier database with the password that it was made with');

  // It is on the page of the volume, too, for whoever comes another way.
  await editor.command('cauldron.show', { view: 'volume', params: { volume: 'diary_data' } });
  const volume = await viewOf('volume');
  await press(volume, 'Show');
  await text(volume, password);
  await picture('volume');
  await editor.command('cauldron.showContainers');
  for await (const event of await cauldron.environments.rm('diary', { volumes: true })) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  assert.deepEqual(await cauldron.keptPasswords(), {}, 'it goes with the data');
}

async function inAContainer(): Promise<void> {
  const list = await viewOf('containers');
  const start = async () => {
    await (await list.waitForSelector('[role="combobox"]', { timeout: 30_000 }))!.click({ count: 3 });
    await page.keyboard.type('postgres:alpine');
    await sleep(1500);
    await page.keyboard.press('Enter');
  };
  await start();
  const field = await list.waitForSelector('form input[aria-label="POSTGRES_PASSWORD"]', { timeout: 120_000 });
  const password = await field!.evaluate((it) => (it as HTMLInputElement).value);
  await picture('container-asks');
  await press(list, 'Run');
  await until('postgres to run', async () => /running for/.test(await row(list, 'postgres')), 120_000);
  await writes('postgres', password);
  await removes('postgres');

  await start();
  await until('postgres to run again', async () => /running for/.test(await row(list, 'postgres')), 120_000);
  await reads('postgres', password);
  const { Config } = await docker.containers.inspect('postgres');
  assert.ok(Config.Env!.includes(`POSTGRES_PASSWORD=${password}`), 'its row can show it');
  await picture('container-again');
  say('a single container has the password of its data again');
}

/** Somebody chooses the volume. After `inAContainer`, there is one with data. */
async function inTheForm(): Promise<void> {
  await docker.containers.remove('postgres', { force: true });
  const kept = (await cauldron.keptPasswords())['postgres-data']!.POSTGRES_PASSWORD!;
  await docker.volumes.create({ Name: 'old-data' });
  await cauldron.files.write({ volume: 'old-data' }, '/PG_VERSION', new TextEncoder().encode('17'));
  await docker.volumes.create({ Name: 'nothing-yet' });
  await editor.command('cauldron.show', { view: 'run', params: { image: 'postgres:alpine' } });
  const form = await viewOf('run');
  const field = 'input[aria-label="Volume"]';
  await until('the data that is there', () => form.$eval(field, (it) => (it as HTMLInputElement).value === 'postgres-data').catch(() => false), 30_000);
  const value = () => form.evaluate(() => {
    const row = [...document.querySelectorAll('input')].find((it) => it.value === 'POSTGRES_PASSWORD')!.parentElement!.parentElement!;
    return [...row.querySelectorAll('input')].at(-1)!.value;
  });
  const choose = async (volume: string) => {
    await form.click(field, { count: 3 });
    await page.keyboard.type(volume);
  };
  assert.equal(await value(), kept);
  await choose('old-data');
  await text(form, 'old-data needs its old password');
  assert.equal(await value(), '');
  await picture('data-of-others');
  await choose('nothing-yet');
  await until('a new one', async () => /^\w+-\w+-\w+-\d+$/.test(await value()));
  const fresh = await value();
  assert.notEqual(fresh, kept);
  await choose('postgres-data');
  await text(form, 'password of postgres-data');
  assert.equal(await value(), kept);
  await choose('nothing-yet');
  await until('the new one again', async () => (await value()) === fresh);
  await press(form, 'Run');
  await writes('postgres', fresh);
  assert.deepEqual(await cauldron.keptPasswords(), { 'postgres-data': { POSTGRES_PASSWORD: kept }, 'nothing-yet': { POSTGRES_PASSWORD: fresh } });
  await docker.containers.remove('postgres', { force: true });
  say('in the form, the password goes along with the volume that somebody types');
}

/** Its address is enough: nobody sees a form, and the engine does all of it. */
async function inARepository(): Promise<void> {
  const from = { git: repository.address };
  const password = 'amber-kelp-otter-5842';
  await finished(cauldron.environments.create({ from, runsOnly: true, filesOnly: true })).catch(() => {});
  await cauldron.files.write({ volume: 'ledger' }, '/.env', new TextEncoder().encode(`DB_PASSWORD=${password}\n`));
  await finished(cauldron.environments.open('ledger', { madeUp: { DB_PASSWORD: password } }));
  await writes('ledger-db-1', password);
  await finished(cauldron.environments.rm('ledger', { files: true }));

  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await (await list.waitForSelector('[role="combobox"]', { timeout: 30_000 }))!.click({ count: 3 });
  await page.keyboard.type(repository.address);
  await sleep(500);
  await page.keyboard.press('Enter');
  await until('the database', async () => (await docker.containers.list()).some(({ Names }) => Names?.includes('/ledger-db-1')), 240_000);
  await reads('ledger-db-1', password);
  // The same for whoever has only read the files of the project.
  assert.equal((await run(await engineOf(page), 'ledger-dev', 'cat .env')).trim(), `DB_PASSWORD=${password}`);
  await picture('repository-again');
  say('a repository opens its earlier database by its address alone');
}

/** Over the network. Inside, postgres lets in everybody. */
async function query(container: string, password: string, sql: string): Promise<string> {
  return (await run(await engineOf(page), container, `PGPASSWORD='${password}' psql -h $(hostname -i | cut -d' ' -f1) -U postgres -Atc "${sql}"`)).trim();
}

async function writes(container: string, password: string): Promise<void> {
  await until('the database', () => query(container, password, 'create table if not exists days (day text)').then(() => true, () => false), 120_000);
  await query(container, password, `insert into days values ('today')`);
  await assert.rejects(query(container, 'wrong', 'select 1'), /password authentication failed/);
}

async function reads(container: string, password: string): Promise<void> {
  await until('the database', () => query(container, password, 'select 1').then(() => true, () => false), 60_000);
  assert.equal(await query(container, password, 'select day from days'), 'today');
}

/** Without its data: that stays. */
async function removes(name: string): Promise<void> {
  const list = await viewOf('containers');
  await choose(name, 'Remove…');
  await list.waitForSelector('[role="alertdialog"]', { timeout: 30_000 });
  await press(list, 'Remove');
  await until(`${name} to go`, async () => !(await row(list, name)), 60_000);
}
