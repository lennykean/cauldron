// Somebody has run a Compose file and removes the project again. It asks only if something would be lost: a file that was
// changed here, or data. The data stays until somebody ticks that it goes, and a later project with the same name only gets
// it if it has the same files, or if the person says so.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/remove.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/remove.ts
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';
import { listOn } from './list.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'remove') } } });
const plain = join(options.out, 'plain');
const notes = join(options.out, 'notes');
for (const folder of [plain, notes]) mkdirSync(folder, { recursive: true });
writeFileSync(join(plain, 'compose.yaml'), 'services:\n  web:\n    image: alpine:3.20.5\n    command: sleep 100000\n    init: true\n    volumes: ["./files:/files"]\n');
mkdirSync(join(plain, 'files'), { recursive: true });
for (const name of ['first', 'second']) {
  const file = join(plain, 'files', name);
  writeFileSync(file, name === 'first' ? 'old' : 'new');
  utimesSync(file, 1_600_000_000, 1_600_000_000);
}
writeFileSync(join(notes, 'compose.yaml'), `services:
  notes:
    image: alpine:3.20.5
    command: sh -c 'echo a line >> /data/lines; sleep 100000'
    init: true
    volumes: ['data:/data']
volumes:
  data:
`);

// Somebody else's files, which have the same name.
const others = join(options.out, 'others', 'notes');
mkdirSync(others, { recursive: true });
writeFileSync(join(others, 'compose.yaml'), readFileSync(join(notes, 'compose.yaml'), 'utf8').replace('a line', 'my line'));

// As many databases: a volume without a name. The last one gets files from the image.
const shelf = join(options.out, 'shelf');
mkdirSync(shelf, { recursive: true });
writeFileSync(join(shelf, 'compose.yaml'), `services:
  shelf:
    image: alpine:3.20.5
    command: sleep 100000
    init: true
    volumes: ['/books', '/empty', '/etc/apk']
`);

// Git does not see what its program writes, and says so.
const diary = join(options.out, 'diary');
mkdirSync(diary, { recursive: true });
writeFileSync(join(diary, 'compose.yaml'), `services:
  diary:
    image: alpine:3.20.5
    command: sleep 100000
    init: true
    volumes: ['./data:/diary']
`);
writeFileSync(join(diary, '.gitignore'), 'data\n');
const repository = await serveRepository(diary, 'diary');
const journal = await serveRepository(notes, 'journal');

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
const { viewOf, text, row, press, drop, choose } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const { docker, cauldron } = await engineOf(page);
const volumesOf = async (name: string) => (await docker.volumes.list()).map(({ Name }) => Name).filter((volume) => volume.startsWith(name));
let code = 0;
try {
  await filesWithOldTimes();
  await isAlone();
  await dataStays();
  await dataGoes();
  await hasNoName();
  await isInTheRepository();
  await isFromTheRepository();
  await isInTheTerminal();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
journal.close();
process.exit(code);

/** A container that belongs to no project: the same question below its row, in Space and in the editor. */
async function isAlone(): Promise<void> {
  const engine = await engineOf(page);
  const make = async () => {
    await start(engine, 'alone', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], Volumes: { '/books': {}, '/empty': {}, '/etc/apk': {} }, HostConfig: { Binds: ['letters:/letters'], Init: true } });
    await run(engine, 'alone', 'echo Once > /books/first');
  };
  const wanted = /Permanently delete the volume “letters” and what “alone” has in \/books\./;
  const list = await viewOf('containers');
  await make();
  await choose('alone', 'Remove…');
  const question = await words();
  say(`asks: ${question}`);
  assert.match(question, wanted);
  assert.match(question, /This also removes what “alone” has in \/etc\/apk\./);
  await picture('alone');
  await press(list, 'Remove');
  await isGone('alone');
  await hasBooks();
  assert.ok((await volumesOf('letters')).length === 1);
  await forgetAll();
  say('the data of a single container stays, too');

  await make();
  void editor.command('cauldron.removeContainer', 'alone');
  const inEditor = await until('the question of the editor', () => page.evaluate(() => (document.querySelector('.monaco-dialog-box') as HTMLElement)?.innerText));
  say(`the editor asks: ${String(inEditor).replace(/\s*\n\s*/g, ' | ')}`);
  assert.match(String(inEditor), /“Remove with Data” permanently deletes the volume “letters”, what “alone” has in \/books\./);
  await picture('editor');
  assert.match(String(inEditor), /“Remove with Data” also removes what “alone” has in \/etc\/apk\./);
  await (await page.waitForSelector('::-p-xpath(//*[contains(@class, "monaco-dialog-box")]//a[normalize-space(.)="Remove"])'))!.click();
  await isGone('alone');
  await hasBooks();
  await forgetAll();

  await make();
  await editor.command('cauldron.show', { view: 'space', params: { find: 'alone' } });
  const space = await viewOf('space', 'alone');
  await press(space, 'Remove alone…');
  const inSpace = await space.waitForSelector('dialog[open]', { timeout: 20_000 });
  const text = await inSpace!.evaluate((it) => (it as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | '));
  say(`Space asks: ${text}`);
  assert.match(text, wanted);
  assert.match(text, /This also removes what “alone” has in \/etc\/apk\./);
  await picture('space');
  await (await inSpace!.$('input[type="checkbox"]'))!.click();
  await press(space, 'Remove');
  await until('the data to go', async () => (await unnamedVolumes()).length + (await volumesOf('letters')).length === 0, 20_000);
  await editor.command('cauldron.showContainers');
  say('and goes with the tick, in Space');
}

/** Two of the three volumes have files. The empty one goes by itself, after the container. */
async function hasBooks(): Promise<void> {
  // While the engine looks whether a volume is empty, that one is not in the list. So two alone do not say that it is over.
  await until('the empty volume to go, and the two others with their files', async () => {
    const volumes = await unnamedVolumes();
    if (volumes.length !== 2) return false;
    const files = await Promise.all(volumes.map((volume) => cauldron.files.list({ volume }, '/')));
    return files.every((all) => all.length > 0) && files.flat().some(({ name }) => name === 'first');
  }, 20_000);
}

async function forgetAll(): Promise<void> {
  for (const volume of [...(await unnamedVolumes()), ...(await volumesOf('letters'))]) await docker.volumes.remove(volume);
}

async function filesWithOldTimes(): Promise<void> {
  const list = await runs(plain, 'plain');
  const engine = await engineOf(page);
  const change = (command: string) => run(engine, 'plain-web-1', `cd /files && ${command}`);
  assert.equal(await change('cat first'), 'old');
  for (const file of ['added', 'first']) {
    const time = await change(`cp -p second ${file} && stat -c %Y ${file}`);
    assert.equal(time.trim(), '1600000000');
    await choose('plain', 'Remove…');
    const outcome = await until('the removal question or the project to go', async () => (await list.$('[role="alertdialog"]')) ? 'asked' : !(await row(list, 'plain')) && 'removed');
    if (outcome === 'removed') {
      await goes('the copy of plain', () => volumesOf('plain'));
      say('the project and its copy are gone');
    }
    assert.equal(outcome, 'asked', `the project was removed without asking after a copy to ${file}`);
    const question = await words();
    say(`after copying to ${file}: ${question}`);
    assert.match(question, /Permanently deleted:/);
    assert.equal(await focused(), 'Cancel');
    await picture(`old-time-${file}`);
    await page.keyboard.press('Enter');
    await until('the question to close', async () => !(await list.$('[role="alertdialog"]')));
    assert.equal(await change(`cat ${file}`), 'new');
    say(`Cancel kept ${file} and its new contents`);
    await change(file === 'added' ? 'rm added' : 'printf old > first && touch -r second first');
  }
  await choose('plain', 'Remove…');
  await isGone('plain');
  assert.equal(await list.$('[role="alertdialog"]'), null);
  assert.deepEqual(await volumesOf('plain'), []);
  say('goes without a question when nothing is lost');
}

async function dataStays(): Promise<void> {
  const list = await runs(notes, 'notes');
  await cauldron.files.write({ volume: 'notes' }, '/.env', new TextEncoder().encode('WRITTEN=here\n'));
  await choose('notes', 'Remove…');
  const question = await words();
  say(`asks: ${question}`);
  await picture('question');
  for (const wanted of ['.env, changed here', 'Permanently delete the volume “data”']) assert.ok(question.includes(wanted), wanted);
  assert.equal(await focused(), 'Cancel', 'Enter loses nothing');
  await page.keyboard.press('Enter');
  await until('the question to close', async () => !(await list.$('[role="alertdialog"]')));
  assert.match(await row(list, 'notes'), /running for/);

  // Without a file that was changed here, there is only the data, and that stays.
  await cauldron.files.remove({ volume: 'notes' }, '/.env');
  await choose('notes', 'Remove…');
  assert.doesNotMatch(await words(), /Permanently deleted:/);
  assert.equal(await focused(), 'Remove');
  await picture('only-data');
  await page.keyboard.press('Enter');
  await isGone('notes');
  assert.deepEqual(await volumesOf('notes'), ['notes_data']);
  const { things } = await cauldron.kept();
  assert.ok(things.some(({ kind, id }) => kind === 'volume' && id === 'notes_data'), 'Space has it');
  say('its data is still there, and its files are not');

  // Other files with this name: Enter begins empty, and says from where the data is.
  const other = await opens(others, 'notes');
  say(`asks: ${await earlier(other)}`);
  assert.match(await earlier(other), /Volume “data”, from other files in the folder “notes”/);
  await picture('from-others');
  await press(other, 'Run');
  await until('notes-2 to run', async () => /running for/.test(await row(other, 'notes-2')), 180_000);
  assert.equal(await linesOf('notes-2'), 1, 'it has begun empty');
  await choose('notes-2', 'Remove…');
  await words();
  await (await other.waitForSelector('[role="alertdialog"] input[type="checkbox"]'))!.click();
  await press(other, 'Remove');
  await isGone('notes-2');
  assert.deepEqual(await volumesOf('notes'), ['notes_data']);
  say('other files begin empty, and the earlier data stays');

  // The same files: Enter uses it.
  const again = await opens(notes, 'notes');
  say(`asks: ${await earlier(again)}`);
  assert.match(await earlier(again), /from the same files/);
  await picture('from-the-same');
  await press(again, 'Run');
  await until('notes to run', async () => /running for/.test(await row(again, 'notes')), 180_000);
  await until('both lines', async () => (await linesOf('notes')) === 2, 30_000);
  say('the same files have their data again');

  // The person can also give it to other files.
  await choose('notes', 'Remove…');
  await words();
  await press(again, 'Remove');
  await isGone('notes');
  const given = await opens(others, 'notes');
  await earlier(given);
  await (await given.waitForSelector('[role="radiogroup"] label:first-of-type input'))!.click();
  await picture('given');
  await press(given, 'Run');
  await until('notes to run', async () => /running for/.test(await row(given, 'notes')), 180_000);
  await until('three lines', async () => (await linesOf('notes')) === 3, 30_000);
  await choose('notes', 'Remove…');
  await words();
  await (await given.waitForSelector('[role="alertdialog"] input[type="checkbox"]'))!.click();
  await press(given, 'Remove');
  await isGone('notes');
  await goes('its data', () => volumesOf('notes'));
  say('and other files only have it because somebody has said so');
}

async function linesOf(name: string): Promise<number> {
  return (await run(await engineOf(page), `${name}-notes-1`, 'cat /data/lines')).trim().split('\n').length;
}

/** What the page says about data that is there already. */
async function earlier(list: Awaited<ReturnType<typeof viewOf>>): Promise<string> {
  const choices = await list.waitForSelector('[role="radiogroup"]', { timeout: 30_000 });
  return choices!.evaluate((it) => (it as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | '));
}

async function dataGoes(): Promise<void> {
  const list = await runs(notes, 'notes');
  const engine = await engineOf(page);
  await until('its own line only', async () => (await run(engine, 'notes-notes-1', 'cat /data/lines')).trim() === 'a line', 30_000);
  await choose('notes', 'Remove…');
  await words();
  await (await list.waitForSelector('[role="alertdialog"] input[type="checkbox"]'))!.click();
  await picture('with-its-data');
  await press(list, 'Remove');
  await isGone('notes');
  await goes('its data', () => volumesOf('notes'));
  say('and with the tick it goes, too');
}

/** What came from the image is not worth a question, and what was written since is. */
async function hasNoName(): Promise<void> {
  const list = await runs(shelf, 'shelf');
  await run(await engineOf(page), 'shelf-shelf-1', 'echo Once > /books/first');
  await choose('shelf', 'Remove…');
  const question = await words();
  say(`asks: ${question}`);
  assert.match(question, /Permanently delete what “shelf” has in \/books\./);
  assert.match(question, /This also removes what “shelf-shelf-1” has in \/etc\/apk\./);
  await picture('without-a-name');
  await press(list, 'Remove');
  await isGone('shelf');
  await hasBooks();
  await forgetAll();

  // Nothing stands in the way of the same name here.
  await runs(shelf, 'shelf');
  await run(await engineOf(page), 'shelf-shelf-1', 'echo Twice > /books/first');
  await choose('shelf', 'Remove…');
  await words();
  await (await list.waitForSelector('[role="alertdialog"] input[type="checkbox"]'))!.click();
  await press(list, 'Remove');
  await isGone('shelf');
  await goes('its data', unnamedVolumes);
  say('data without a name stays, too, and goes with the tick');
}

async function unnamedVolumes(): Promise<string[]> {
  return (await docker.volumes.list()).filter(({ Labels }) => Labels?.['com.docker.volume.anonymous'] !== undefined).map(({ Name }) => Name);
}

/** Its files are in no other place, although they belong to a repository. */
async function isInTheRepository(): Promise<void> {
  const make = async () => {
    for await (const event of await cauldron.environments.create({ from: { git: repository.address }, runsOnly: true })) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  };
  await make();
  const list = await viewOf('containers');
  await choose('diary', 'Remove…');
  await isGone('diary');
  assert.equal(await list.$('[role="alertdialog"]'), null);
  say('a repository as it was goes without a question');
  await make();
  await run(await engineOf(page), 'diary-diary-1', 'echo Dear > /diary/today');
  await choose('diary', 'Remove…');
  const question = await words();
  assert.match(question, /Permanently deleted: data, changed here/);
  await picture('repository');
  say(`asks: ${question}`);
  await press(await viewOf('containers'), 'Remove');
  await isGone('diary');
  await goes('what Git has needed', unnamedVolumes);
}

/** The files of a repository are there before the page is. Going back takes them away, and nothing else. */
async function isFromTheRepository(): Promise<void> {
  const list = await viewOf('containers');
  const looks = async () => {
    // With the last project, the first page takes the place of the list, and the field is another one.
    await list.locator('input[role=combobox]').click({ count: 3 });
    await page.keyboard.type(journal.address);
    // The lines are drawn again with each letter, so this looks for it until the click has worked.
    await list.locator('::-p-xpath(//*[@role="option"][contains(., "Run ")])').click();
    await text(list, 'alpine:3.20.5');
  };
  await looks();
  await press(list, 'Run');
  await until('journal to run', async () => /running for/.test(await row(list, 'journal')), 180_000);
  await choose('journal', 'Remove…');
  await words();
  await press(list, 'Remove');
  await isGone('journal');
  assert.deepEqual(await volumesOf('journal'), ['journal_data']);

  await looks();
  assert.match(await earlier(list), /from the same repository/);
  await picture('from-the-repository');
  await press(list, 'Back');
  await until('the copy to go', async () => (await volumesOf('journal')).length === 1, 30_000);
  assert.deepEqual(await volumesOf('journal'), ['journal_data'], 'going back keeps the data');

  // Begin empty: the copy gets another name, and the data stays.
  await looks();
  await earlier(list);
  await (await list.waitForSelector('[role="radiogroup"] label:last-of-type input'))!.click();
  await press(list, 'Run');
  await until('journal-2 to run', async () => /running for/.test(await row(list, 'journal-2')), 180_000);
  assert.equal((await run(await engineOf(page), 'journal-2-notes-1', 'cat /data/lines')).trim().split('\n').length, 1);
  assert.ok((await volumesOf('journal')).includes('journal_data'));
  await finishedWith('journal-2');

  await looks();
  await earlier(list);
  await press(list, 'Run');
  await until('journal to run', async () => /running for/.test(await row(list, 'journal')), 180_000);
  await until('both lines', async () => (await run(await engineOf(page), 'journal-notes-1', 'cat /data/lines')).trim().split('\n').length === 2, 30_000);
  await finishedWith('journal');
  say('the same repository has its data again, or begins empty, and going back loses nothing');
}

async function finishedWith(name: string): Promise<void> {
  for await (const event of await cauldron.environments.rm(name, { volumes: true })) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  await isGone(name);
}

/** There it is Docker: the volumes of a project with this name are used again. */
async function isInTheTerminal(): Promise<void> {
  const list = await runs(notes, 'notes');
  const engine = await engineOf(page);
  await until('its line', async () => (await linesOf('notes')) === 1, 30_000);
  await choose('notes', 'Remove…');
  await words();
  await press(list, 'Remove');
  await isGone('notes');
  await editor.command('workbench.action.terminal.new');
  const terminal = await until('the terminal', async () => (await docker.containers.list()).find(({ Labels }) => Labels?.['cauldron.terminal'] !== undefined)?.Id, 60_000);
  const file = Buffer.from(readFileSync(join(notes, 'compose.yaml'))).toString('base64');
  await run(engine, terminal as string, `mkdir -p /tmp/notes && cd /tmp/notes && echo ${file} | base64 -d > compose.yaml && docker compose up -d`);
  await until('both lines', async () => (await linesOf('notes')) === 2, 30_000);
  await run(engine, terminal as string, 'cd /tmp/notes && docker compose down -v');
  assert.deepEqual(await volumesOf('notes'), []);
  say('and `docker compose up` in the terminal uses it again, as with Docker');
}

/** Drops the folder, and gives the project its name. */
async function opens(folder: string, name: string) {
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]', { timeout: 30_000 });
  await sleep(1000);
  await drop(folder);
  await press(list, 'Only Run…');
  await text(list, 'alpine:3.20.5');
  await (await list.waitForSelector('input[aria-label="Name"]'))!.click({ count: 3 });
  await page.keyboard.type(name);
  return list;
}

async function runs(folder: string, name: string) {
  const list = await opens(folder, name);
  await page.keyboard.press('Enter');
  await until(`${name} to run`, async () => /running for/.test(await row(list, name)), 180_000);
  return list;
}

/** What the question says. */
async function words(): Promise<string> {
  const question = await (await viewOf('containers')).waitForSelector('[role="alertdialog"]', { timeout: 30_000 });
  return question!.evaluate((it) => (it as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | '));
}

async function focused(): Promise<string> {
  return (await viewOf('containers')).evaluate(() => (document.activeElement as HTMLElement).innerText);
}

/** Volumes go after the containers and the row, so nobody can count on it at once. */
async function goes(what: string, volumes: () => Promise<string[]>): Promise<void> {
  await until(`${what} to go`, async () => (await volumes()).length === 0, 20_000);
}

async function isGone(name: string): Promise<void> {
  const list = await viewOf('containers');
  await until(`${name} to go`, async () => !(await row(list, name)), 60_000);
}
