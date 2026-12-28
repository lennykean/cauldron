// A restored note can be older than its volume. Consent to remove a different volume must not erase it.
//   node tests/story/anonymous.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { finish } from '../../tools/finish.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start, type Engine } from './containers.ts';
import { listOn } from './list.ts';

const { values: { out } } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'anonymous') } } });
mkdirSync(out, { recursive: true });
const editor = await openPage({ address: '', args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1'] });
const { page } = editor;
const { viewOf, row, press, choose } = listOn(page);
const picture = (name: string) => page.screenshot({ path: join(out, name + '.png') });
const note = 'personal-archive\n';
const letter = 'display\n';
const removeWithData = 'Remove with Data';
type Place = 'row' | 'editor' | 'space';

let status = 0;
try {
  console.log(await editor.browser.version());
  await page.setViewport({ width: 1385, height: 800 });
  await check(await engineOf(page));
} catch (error) {
  console.error(error);
  status = 1;
} finally {
  try { await picture('end'); } finally { await editor.close(); }
}
await finish(status);

async function check(engine: Engine): Promise<void> {
  const { docker, cauldron } = engine;
  const containers = () => docker.containers.list({ all: true });
  const names = async () => (await docker.volumes.list()).map(({ Name }) => Name);
  const contents = async (volume: string) => (await names()).includes(volume)
    ? new TextDecoder().decode(await cauldron.files.read({ volume }, '/note')) : null;
  const observations = [];
  for (const [place, withData] of [['row', true], ['editor', true], ['space', true], ['row', false], ['editor', false]] as const) {
    await start(engine, 'notes', { Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], Volumes: { '/books': {} }, HostConfig: { Binds: ['letters:/letters'] } });
    await run(engine, 'notes', 'echo personal-archive > /books/note && touch -t 200001010000 /books/note && echo display > /letters/note');
    const container = (await containers()).find(item => item.Names?.includes('/notes'))!;
    const id = container.Mounts.find(mount => mount.Destination === '/books')!.Name!;
    const volume = await docker.volumes.inspect(id);
    const [file] = await cauldron.files.list({ volume: id }, '/');
    assert.ok(volume.Labels?.['com.docker.volume.anonymous'] !== undefined);
    assert.equal(file.name, 'note');
    assert.equal(file.size, 17);
    assert.equal(file.modified, Date.UTC(2000, 0, 1));
    assert.ok(file.modified < Date.parse(volume.CreatedAt!));
    assert.equal(await contents(id), note);
    assert.equal(await contents('letters'), letter);
    console.log('Before', { place, withData, id, file, note, letter });

    const list = await viewOf('containers');
    await until('the notes row', () => row(list, 'notes'));
    const words = await remove(place, withData);
    await until('the container to go', async () => !(await containers()).some(item => item.Id === container.Id));
    const current = await viewOf('containers');
    await until('the row to go', async () => !(await row(current, 'notes')));
    if (withData) await until('letters to go', async () => !(await names()).includes('letters'));
    const named = words.includes('/books');
    if (withData && named) await until('the volume under /books to go', async () => !(await names()).includes(id));
    const after = { place, withData, id, words, books: await contents(id), letters: await contents('letters') };
    console.log('After', JSON.stringify(after));
    observations.push(after);
    if (!withData) await docker.volumes.remove('letters');
  }

  // Read the original IDs again after all removals. Check for actual loss before checking the wording.
  const results = await Promise.all(observations.map(async item => ({ ...item, final: await contents(item.id) })));
  console.log('Final', JSON.stringify(results));
  for (const { place, withData, words, books, letters, final } of results) {
    const expected = withData && words.includes('/books') ? null : note;
    assert.equal(books, expected, `${place} changed /books without the matching choice`);
    assert.equal(final, expected, `${place} left the wrong data in /books`);
    assert.equal(letters, withData ? null : letter);
  }
  for (const { place, words } of observations) {
    if (place === 'editor') assert.match(words, /“Remove with Data” also removes what “notes” has in \/books\./);
    else assert.match(words, /This also removes what “notes” has in \/books\./);
  }
}

async function remove(place: Place, withData: boolean): Promise<string> {
  const shot = withData ? place : place + '-default';
  if (place === 'editor') {
    const done = editor.command('cauldron.removeContainer', 'notes');
    const words = await until('editor question', () => page.evaluate(() => (document.querySelector('.monaco-dialog-box') as HTMLElement)?.innerText));
    assert.match(words, /letters/);
    await picture(shot);
    const button = withData ? removeWithData : 'Remove';
    console.log('Editor button', button, words);
    await editor.clickInDialog(button);
    await done;
    return words;
  }

  const space = place === 'space';
  if (space) await editor.command('cauldron.show', { view: 'space', params: { find: 'notes' } });
  const frame = space ? await viewOf('space', 'notes') : await viewOf('containers');
  if (space) await press(frame, 'Remove notes…');
  else await choose('notes', 'Remove…');
  const question = (await frame.waitForSelector(space ? 'dialog[open]' : '[role=alertdialog]'))!;
  let words = '';
  for (const input of await question.$$('input[type=checkbox]')) {
    const label = await input.evaluate(field => field.closest('label')!.innerText);
    const checked = await input.evaluate(field => (field as HTMLInputElement).checked);
    if (label.includes('letters')) {
      words = label;
      assert.equal(checked, false);
      if (withData) await input.click();
      assert.equal(await input.evaluate(field => (field as HTMLInputElement).checked), withData);
    } else if (/Also remove/.test(label) && checked) await input.click();
  }
  assert.match(words, /letters/);
  await picture(shot);
  console.log(place, 'Remove, data checked', withData, words);
  await press(frame, 'Remove');
  if (space) {
    await until('Space to close the question', async () => !(await frame.$('dialog[open]')));
    await editor.command('cauldron.showContainers');
  }
  return words;
}
