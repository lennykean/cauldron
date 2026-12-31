// Cauldron's own files in the explorer: somebody brings a folder in from this PC, changes a file, lets a project use it, sees
// who can read it, takes it back, and takes the folder out again. Then a volume, a container that is stopped, and one that
// goes away while its file is open.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/own-files.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/own-files.ts
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { ElementHandle } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, ignoreClosed, run, start } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'own-files') } } });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

// What is on this PC. The key is invented.
const onPc = join(options.out, '.aws');
mkdirSync(onPc, { recursive: true });
writeFileSync(join(onPc, 'config'), '[default]\nregion = eu-central-1\n');
writeFileSync(join(onPc, 'credentials'), '[default]\naws_access_key_id = INVENTED\n');

const CAULDRON = `dev:
  image: alpine:3.20.5
needs:
  files:
    ~/.aws: To upload the pictures
services:
  api:
    image: alpine:3.20.5
    command: sleep 100000
    volumes: ['~/.aws:/root/.aws:ro']
    init: true
`;

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
// What goes to the clipboard stays here, and not on the one of whoever runs this.
await page.evaluate(() => {
  let text = '';
  Object.assign(navigator.clipboard, { writeText: async (next: string) => void (text = next), readText: async () => text });
});
const undoKey = process.platform === 'darwin' ? 'Meta' : 'Control';
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const engine = await engineOf(page);
const { cauldron, docker } = engine;
const encode = (text: string) => new TextEncoder().encode(text);
const read = async (path: string) => new TextDecoder().decode(await cauldron.files.read({ host: true }, path));
const bar = () => page.evaluate(() => (document.querySelector('.editor-group-container.active .file-bar .text') as HTMLElement | null)?.innerText ?? '');
/** What somebody can choose now. A list that is closed still has its text. */
const list = () => page.evaluate(() => {
  const list = document.querySelector<HTMLElement>('.quick-input-list');
  return list?.checkVisibility() ? list.innerText : '';
});
let code = 0;
try {
  await comesFromThePc();
  await changesAFile();
  await aProjectMayUseIt();
  await takesItBack();
  await goesOutAgain();
  await opensOtherPlaces();
  await losesAContainer();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  console.log(editor.log.slice(-20).join('\n'));
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
rmSync(onPc, { recursive: true, force: true });
process.exit(code);

async function comesFromThePc(): Promise<void> {
  await editor.command('cauldron.openOwnFiles');
  const { x, y } = await middleOf(await row('~'));
  // As the browser does it when somebody drags a folder in from the desktop.
  const session = await page.createCDPSession();
  const data = { items: [], files: [onPc], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await session.send('Input.dispatchDragEvent', { type, x, y, data });
  await until('the folder', async () => (await cauldron.files.list({ host: true }, '/root/.aws').catch(() => [])).length === 2, 30_000);
  assert.match(await read('/root/.aws/credentials'), /INVENTED/);
  await until('its row', () => row('.aws'));
  say('a folder has come from this PC');
}

async function privateBar(timeout?: number): Promise<void> {
  await until('the private bar', async () => (await bar()) === 'Private', timeout);
  const selector = '.editor-group-container.active .file-bar';
  assert.ok(await page.$(`${selector} .codicon-lock`));
  assert.equal(await page.$(`${selector} .monaco-button`), null);
}

async function changesAFile(): Promise<void> {
  await (await row('.aws')).click();
  await (await row('config')).click({ count: 2 });
  await privateBar();
  const dialog = editor.command('cauldron.whoCanSee');
  const words = await until('private file access', async () => {
    const text = await editor.text('.monaco-dialog-box');
    return text.includes('File Access — ~/.aws/config') && text;
  });
  assert.match(String(words), /Private/);
  assert.doesNotMatch(String(words), /Who can read|You|Revoke…/);
  await page.keyboard.press('Escape');
  await dialog;
  await page.click('.monaco-editor .view-lines');
  await editor.command('cursorBottom');
  await page.keyboard.type('output = json');
  await editor.command('workbench.action.files.save');
  await until('the change', async () => /output = json/.test(await read('/root/.aws/config')));
  assert.equal(await run(engine, await terminal(), 'cat /root/.aws/config'), await read('/root/.aws/config'));
  say('a change is in the file, and in the terminal');
  await picture('changed');
}

async function aProjectMayUseIt(): Promise<void> {
  await docker.volumes.create({ Name: 'pictures' });
  await cauldron.files.write({ volume: 'pictures' }, '/.cauldron', encode(CAULDRON));
  void (async () => {
    for await (const _ of await cauldron.environments.create({ from: { volume: 'pictures' } }));
  })().catch(ignoreClosed);
  const question = '.cauldron-dialog.corner';
  await until('the question', () => page.$(question), 120_000);
  // Its buttons do nothing at first: somebody may be about to click something else.
  await sleep(700);
  await picture('question');
  await editor.clickInDialog('Give to pictures');
  await until('the container', async () => (await docker.containers.list()).some(({ Names }) => Names?.includes('/pictures-api-1')), 120_000);
  assert.match(await run(engine, 'pictures-api-1', 'cat /root/.aws/config'), /output = json/);
  await until('the bar', async () => /^Read access · “pictures”/.test(await bar()), 20_000);
  say(`the project has it, and above the file it says: ${await bar()}`);
  await picture('a-project');
}

async function takesItBack(): Promise<void> {
  await clickInBar('File Access…');
  const words = await until('file access', async () => {
    const text = await editor.text('.monaco-dialog-box');
    return text.includes('File Access — ~/.aws/config') && text;
  });
  assert.match(String(words), /Environment “pictures” · ~\/\.aws/);
  assert.doesNotMatch(String(words), /Who can read|You/);
  say(`File Access\n${String(words).replaceAll(/^/gm, '          ')}`);
  await picture('who');
  // Somebody who only wanted to look presses Enter, and then Escape. Nothing has changed.
  await sleep(500);
  await page.keyboard.press('Enter');
  await until('the list', async () => /pictures/.test(await list()));
  await picture('take-back');
  await page.keyboard.press('Escape');
  await sleep(1000);
  assert.match(await bar(), /^Read access · “pictures”/);
  await clickInBar('File Access…');
  await editor.clickInDialog('Revoke…');
  await until('the list', async () => /pictures/.test(await list()));
  await page.keyboard.press('Enter');
  await until('the message', async () => /Revoked .*“pictures”/.test(await editor.text('.notifications-toasts')));
  // Its container was started with the folder, and still has it.
  await until('the bar', async () => /^Read access · “pictures-api-1”/.test(await bar()), 20_000);
  await picture('taken-back');
  await docker.containers.remove('pictures-api-1', { force: true });
  await privateBar(20_000);
  say('after "Revoke" and without the container, no project can read it');
}

async function goesOutAgain(): Promise<void> {
  // Nobody can click in the browser's own dialog here, so a folder of the page takes the place of one on this PC.
  await page.evaluate(() => {
    const showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('downloads', { create: true });
    Object.assign(window, { showDirectoryPicker });
  });
  await select('.aws');
  await editor.command('explorer.download');
  await until('the download', () =>
    page.evaluate(async () => {
      try {
        const folder = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('downloads')).getDirectoryHandle('.aws');
        return /output = json/.test(await (await (await folder.getFileHandle('config')).getFile()).text());
      } catch {
        return false;
      }
    }), 30_000);
  await select('.aws');
  void editor.command('deleteFile');
  await editor.clickInDialog('Delete');
  await until('the folder to go', async () => !(await cauldron.files.list({ host: true }, '/root')).some(({ name }) => name === '.aws'));
  say('the folder is on this PC again, and gone here');
}

async function opensOtherPlaces(): Promise<void> {
  await start(engine, 'notes-db', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['notes:/data'], Init: true } });
  await run(engine, 'notes-db', 'echo max_connections = 100 > /data/notes.conf; echo hello > /etc/greeting');
  void editor.command('cauldron.openPlace');
  await until('the list', async () => /notes/.test(await list()));
  await page.keyboard.type('notes');
  await sleep(500);
  await picture('open');
  await page.keyboard.press('Enter');
  await (await row('notes.conf')).click({ count: 2 });
  await until('the bar', async () => /^“notes-db” can write here/.test(await bar()));
  await picture('volume');
  say(`above a file of a volume it says: ${await bar()}`);
}

async function losesAContainer(): Promise<void> {
  await docker.containers.stop('notes-db', { timeout: 0 });
  await editor.command('cauldron.openFiles', { container: 'notes-db', path: '/etc/alpine-release' });
  // A preview would give its place to the next file.
  await editor.command('workbench.action.keepEditor');
  await editor.command('cauldron.openFiles', { container: 'notes-db', path: '/etc/greeting' });
  assert.ok((await editor.tabs()).includes('alpine-release'));
  await until('the bar', async () => (await bar()) === '“notes-db” is stopped');
  await page.click('.editor-group-container.active .monaco-editor .view-lines');
  await page.keyboard.type('Oh, ');
  await docker.containers.remove('notes-db', { force: true });
  await until('the bar', async () => (await bar()) === '“notes-db” was removed. This unsaved text is only here now.', 20_000);
  await picture('gone');
  assert.ok(!(await editor.tabs()).includes('alpine-release'), 'what was saved closes');
  // Undo brings back what was saved. The text must stay there.
  await page.keyboard.down(undoKey);
  await page.keyboard.press('z');
  await page.keyboard.up(undoKey);
  await sleep(1500);
  assert.ok((await editor.tabs()).includes('greeting'));
  say('files close with their container, and what was not saved stays');
}

/** Cauldron's own terminal, as a container. */
async function terminal(): Promise<string> {
  if (!(await docker.containers.list()).some(({ Names }) => Names?.includes('/cauldron-terminal'))) await editor.command('workbench.action.terminal.new');
  await until('the terminal', async () => (await docker.containers.list()).some(({ Names }) => Names?.includes('/cauldron-terminal')), 60_000);
  return 'cauldron-terminal';
}

async function clickInBar(label: string): Promise<void> {
  const button = await until(`the button ${label}`, () => page.$(`.editor-group-container.active .file-bar ::-p-aria([name="${label}"][role="button"])`));
  await (button as ElementHandle<Element>).click();
}

/** The first row of the explorer with this name. */
async function row(name: string): Promise<ElementHandle<Element>> {
  return until(`${name} in the explorer`, async () => {
    for (const it of await page.$$('.explorer-folders-view .monaco-list-row')) {
      if (await it.evaluate((it, name) => it.querySelector('.label-name')?.textContent === name, name)) return it;
    }
    return undefined;
  }, 30_000);
}

/** Commands of the explorer are for what is selected. An ordinary click would also open or close a folder. */
async function select(name: string): Promise<void> {
  await (await row(name)).click({ button: 'right' });
  await until('the menu', () => page.$('.context-view .monaco-menu'));
  await page.keyboard.press('Escape');
  await sleep(300);
}

async function middleOf(element: ElementHandle<Element>): Promise<{ x: number; y: number }> {
  const { x, y, width, height } = (await element.boundingBox())!;
  return { x: x + width / 2, y: y + height / 2 };
}
