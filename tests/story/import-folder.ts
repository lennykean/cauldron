// A file disappears between dropping the folder and opening the project.
//   node tests/story/import-folder.ts --out FOLDER
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { finish } from '../../tools/finish.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf } from './containers.ts';
import { listOn } from './list.ts';

const { values: { out } } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'import-folder') } } });
mkdirSync(out, { recursive: true });
const editor = await openPage({ address: '', profile: process.env.QA_PROFILE });
const { page } = editor;
const { viewOf, press, drop, text, row, answer } = listOn(page);
const picture = (name: string) => editor.screenshot(join(out, name + '.png'));
const root = mkdtempSync(join(tmpdir(), 'folder-'));
const folder = join(root, 'notebook');
const saved = join(root, 'original.txt');
/** The browser reads 24 files at the same time, so the last of these are far behind the first one that is missing. */
const pages = Array.from({ length: 30 }, (_, i) => `page-${i}.txt`);
const gone = ['page-27.txt', 'page-28.txt', 'page-9.txt'];
const original = 'the selected file';
const replacement = 'current document, reselected';
const reads: string[] = [];
page.on('console', message => {
  if (message.text().startsWith('draft-read ')) {
    console.log(message.text());
    reads.push(message.text());
  }
});

let status = 0;
try {
  mkdirSync(folder);
  // Keep the development container and the Compose service on the same local image.
  writeFileSync(join(folder, '.cauldron'), 'dev:\n  image: alpine:3.20.5\n');
  writeFileSync(join(folder, 'compose.yaml'), 'services:\n  notebook:\n    image: alpine:3.20.5\n    command: sleep 1000\n');
  writeFileSync(join(folder, 'draft.txt'), original);
  writeFileSync(join(folder, 'other.txt'), 'incoming');
  for (const page of pages) writeFileSync(join(folder, page), page);
  console.log(await editor.browser.version());
  await page.setViewport({ width: 1385, height: 840 });
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]', { timeout: 15000 });
  const { cauldron, docker } = await engineOf(page);
  const volumes = async () => (await docker.volumes.list()).map(({ Name }) => Name).sort();
  const before = await volumes();
  console.log('Original volumes', before);
  const choose = async () => {
    await drop(folder);
    await text(list, 'in the editor, or only run it?', 10000);
  };
  const screen = () => list.evaluate(() => document.body.innerText.replace(/\s*\n\s*/g, ' | '));
  const projects = async () => (await cauldron.environments.list()).map(({ name, volume, operation }) =>
    ({ name, volume, command: operation?.command, code: operation?.code }));
  const inventory = async (volume: string) => {
    const result: Record<string, string> = {};
    for (const { name } of await cauldron.files.list({ volume }, '/')) {
      result[name] = new TextDecoder().decode(await cauldron.files.read({ volume }, '/' + name));
    }
    return result;
  };
  /** The buttons are drawn again when the row of the unfinished project goes, so a click before that can miss. */
  const asks = async (view: Awaited<ReturnType<typeof viewOf>>, wanted: string) => {
    await text(view, wanted, 14000);
    await text(view, 'Get started', 8000);
  };
  /** From the start page: a window leaves its project when that is removed, and this way to the engine goes with it. */
  const removes = async () => {
    await page.goto(new URL('/', page.url()).href);
    const view = await viewOf('containers');
    const engine = await engineOf(page);
    for await (const event of await engine.cauldron.environments.rm('notebook', { volumes: true })) if (event.type === 'end') assert.equal(event.code, 0, event.error);
    await view.waitForSelector('[role="combobox"]', { timeout: 15000 });
    console.log('Removed the project');
    return { view, engine };
  };
  await choose();
  console.log('Chosen', await screen());
  await picture('chosen');

  // Observe the original browser promise. Do not substitute file contents or synthesize a failure.
  await list.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function () {
      const result = read.call(this);
      if (this.name === 'draft.txt') {
        result.then(
          bytes => console.info('draft-read success ' + bytes.byteLength),
          error => console.info('draft-read failure ' + error.name + ' ' + error.message),
        );
      }
      return result;
    };
  });
  renameSync(join(folder, 'draft.txt'), saved);
  for (const page of gone) rmSync(join(folder, page));
  assert.equal(readFileSync(saved, 'utf8'), original);
  await press(list, 'Open');
  await until('the original File read', () => reads.length > 0, 12000);
  const first = await until('the error or the project opening', async () => {
    const message = await screen().catch(() => '<left the list>');
    const current = await projects();
    if (message.includes('Try Again') || current.some(row => row.command === 'open')) return { message, current };
  }, 14000);
  console.log('First attempt', first, 'volumes', await volumes());
  await picture('first');
  assert.match(reads[0]!, /^draft-read failure /);
  assert.deepEqual(first.current, [], 'The page asks before the unfinished project is gone');
  // One question for all, also for the one that the copy had not reached.
  assert.match(first.message, /Cannot read draft\.txt, page-27\.txt, page-28\.txt and 1 more file\./);
  assert.match(first.message, /Open Without Them/);
  const isClean = async (when: string) => {
    await until('nothing to be left ' + when, async () => !(await projects()).length && JSON.stringify(await volumes()) === JSON.stringify(before), 8000);
  };
  await isClean('while the page asks');
  await press(list, 'Cancel');
  assert.doesNotMatch(await screen(), /cannot read/i);
  await isClean('after Cancel');

  // Some other program saves a file in place, and makes a new one.
  await choose();
  writeFileSync(join(folder, 'draft.txt'), 'older');
  await press(list, 'Cancel');
  await choose();
  writeFileSync(join(folder, 'draft.txt'), replacement);
  writeFileSync(join(folder, 'new.txt'), 'made meanwhile');
  await press(list, 'Open');
  await asks(list, 'Cannot read draft.txt.');
  await picture('changed');
  await isClean('while the page asks again');
  await press(list, 'Try Again');
  const opened = await until('the reselected folder to open', async () =>
    (await projects()).find(row => row.name === 'notebook' && row.command === 'open' && typeof row.code === 'number'), 18000);
  assert.ok(opened.volume, 'The new project has no volume');
  const files = await inventory(opened.volume);
  console.log('After reselecting the same folder', opened, files, reads);
  assert.ok(reads.some(value => value.startsWith('draft-read success ')));
  assert.equal(readFileSync(saved, 'utf8'), original);
  assert.deepEqual((await projects()).map(project => project.name), ['notebook']);
  assert.deepEqual(files, {
    '.cauldron': readFileSync(join(folder, '.cauldron'), 'utf8'),
    'compose.yaml': readFileSync(join(folder, 'compose.yaml'), 'utf8'),
    'draft.txt': replacement,
    'other.txt': 'incoming',
    'new.txt': 'made meanwhile',
    ...Object.fromEntries(pages.filter((page) => !gone.includes(page)).map((page) => [page, page])),
  });
  assert.equal(opened.code, 0);
  const dev = await docker.containers.inspect('notebook-dev');
  console.log('Development container', dev.Config.Image, dev.State.Running);
  assert.equal(dev.State.Running, true);

  // Without the file, and the project says so for as long as it is there.
  const { view: lists, engine: later } = await removes();
  await drop(folder);
  await text(lists, 'in the editor, or only run it?', 10000);
  rmSync(join(folder, 'draft.txt'));
  await press(lists, 'Open');
  await asks(lists, 'Open Without It');
  await press(lists, 'Open Without It');
  const without = await until('the project without the file', async () =>
    (await later.cauldron.environments.list()).find(({ operation }) => operation?.command === 'open' && typeof operation.code === 'number'), 18000);
  assert.equal(without.name, 'notebook');
  assert.deepEqual(without.source && 'left' in without.source && without.source.left, [{ path: 'draft.txt', reason: 'could not be read' }]);
  const names = (await later.cauldron.files.list({ volume: without.volume! }, '/')).map(({ name }) => name);
  assert.deepEqual([names.includes('draft.txt'), names.includes('new.txt'), names.length], [false, true, Object.keys(files).length - 1]);
  const view = await viewOf('project', 'Not copied from this');
  await view.click('section:has(details) button[aria-label="Close"]');
  await until('the introduction to go', () => view.evaluate(() => !document.body.innerText.includes('Changes here only reach the folder')));
  const address = new URL(page.url());
  address.searchParams.set('project', 'notebook');
  await page.goto(address.href);
  const again = await viewOf('project', 'Not copied from this');
  await again.click('section:has(details) summary');
  await text(again, 'draft.txt could not be read', 5000);
  await picture('note');
  console.log('Opened without the file, and the note stays');

  // The same question before containers only run. Try Again comes back to what they are.
  const { view: last, engine: runs } = await removes();
  await drop(folder);
  await press(last, 'Only Run…');
  await last.waitForSelector('input[aria-label="Name"]', { timeout: 10000 });
  writeFileSync(join(folder, 'new.txt'), 'changed before Run');
  await press(last, 'Run');
  await asks(last, 'Run Without It');
  await picture('run-asks');
  await press(last, 'Try Again');
  await last.waitForSelector('input[aria-label="Name"]', { timeout: 10000 });
  await press(last, 'Run');
  await until('notebook to run', async () => /running for/.test(await row(last, 'notebook')), 60000);
  const { volume } = (await runs.cauldron.environments.list()).find(({ name }) => name === 'notebook')!;
  assert.equal(new TextDecoder().decode(await runs.cauldron.files.read({ volume: volume! }, '/new.txt')), 'changed before Run');
  for await (const event of await runs.cauldron.environments.rm('notebook', { volumes: true })) void event;
  console.log('Ran what Try Again has read');

  // The browser does not look into a chosen folder again, so there Try Again has to ask for it.
  chmodSync(join(folder, 'new.txt'), 0);
  await answer(last, () => press(last, 'Open Folder'), folder);
  await asks(last, 'Cannot read new.txt');
  chmodSync(join(folder, 'new.txt'), 0o644);
  await answer(last, () => press(last, 'Try Again'), folder);
  const picked = await until('the chosen folder to open', async () =>
    (await runs.cauldron.environments.list()).find(({ operation }) => operation?.command === 'open' && typeof operation.code === 'number'), 18000);
  assert.equal(new TextDecoder().decode(await runs.cauldron.files.read({ volume: picked.volume! }, '/new.txt')), 'changed before Run');
  console.log('Opened the folder that was chosen again');
} catch (error) {
  console.error('Import failed', error, reads);
  status = 1;
} finally {
  try {
    await picture('result');
  } finally {
    rmSync(root, { recursive: true });
    await editor.close();
  }
}
await finish(status);
