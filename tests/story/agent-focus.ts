// node tests/story/agent-focus.ts
// Open the chooser without starting any agent. No commands are submitted in the terminal.
import assert from 'node:assert/strict';
import { PROJECT_SHELL } from '../../extension/container-tools/terminals/addresses.ts';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { engineOf, finished } from './containers.ts';
import type { Editor } from './story.ts';

const shortcut = process.platform === 'darwin' ? ['Control', 'Meta', 'i'] : ['Control', 'Alt', 'i'];
const choice = '.cauldron-agents button.kind';
const shell = '.part.panel .terminal-wrapper.active';
let width = 1400;
const home = await openPage({
  address: '',
  prepare: (page) => page.setViewport({ width, height: 900 }),
});
try {
  const { docker, cauldron: { environments, terminals } } = await engineOf(home.page);
  const expected: string[] = [];
  const template = (await environments.templates()).find((one) => one.title === 'Node.js');
  assert.ok(template);
  for (const name of ['elm', 'willow']) {
    width = name === 'elm' ? 1400 : 2060;
    await finished(environments.create({ name, from: { template: template.id } }));
    const editor = await home.openWindow(`?project=${name}`);
    try {
      await check(editor);
      expected.push((await docker.containers.inspect(`${name}-dev`)).Id);
    } finally {
      await editor.page.close();
    }
  }
  // Opening the chooser must leave exactly one ordinary shell per project and no Agent sessions.
  const shells = await terminals.list();
  assert.deepEqual(shells.map(({ container }) => container), expected);
  assert.ok(shells.every(({ labels, state }) => labels[PROJECT_SHELL] && !labels['cauldron.agent'] && state === 'running'));
} finally {
  await home.close();
}

async function check(editor: Editor): Promise<void> {
  const { page } = editor;
  const focused = (selector: string) => page.evaluate((s) => document.hasFocus() && !!document.activeElement?.closest(s), selector);
  const first = () => page.evaluate((s) => {
    const button = document.querySelector(s);
    return !!button && document.hasFocus() && document.activeElement === button;
  }, choice);
  const text = () => page.$$eval('.part.editor .monaco-editor .view-line', (lines) => lines.map((line) => line.textContent?.trim()).join(''));
  const letters = async () => (await text()).length;
  const prompt = () => page.$$eval(`${shell} .xterm-rows > div`, (rows) =>
    rows.map((row) => row.textContent?.replaceAll(/\s/g, '')).filter(Boolean).at(-1));
  const shown = (selector: string) => page.evaluate((s) => !!document.querySelector(s)?.checkVisibility(), selector);
  const code = '.part.editor .monaco-editor';
  await page.waitForSelector('.agent-button', { visible: true });
  await until('ordinary prompt', async () => /[#$]$/.test((await prompt()) ?? ''));
  await editor.command('workbench.action.files.newUntitledFile');
  await until('empty editor focused', async () => (await focused(code)) && (await letters()) === 0);

  // Type immediately, before inspecting focus. The first key must not change the document.
  const initial = await prompt();
  await editor.press(...shortcut);
  await page.keyboard.press('x');
  await page.waitForSelector(choice, { visible: true });
  const firstKey = { choice: await first(), letters: await letters() };
  await page.keyboard.press('Escape');
  const afterEscape = await focused(code) ? 'editor' : await focused(choice) ? 'choice' : 'other';
  await page.click(`${code} .view-line`);
  await page.keyboard.press('y');
  await until('typed after a deliberate click', async () => (await letters()) === firstKey.letters + 1);
  assert.ok(await focused(code));
  assert.ok((await prompt()) === initial);
  console.log(width, 'first key', firstKey, 'after Escape', afterEscape, 'after click', await letters());
  assert.deepEqual(firstKey, { choice: true, letters: 0 });

  await editor.press(...shortcut);
  await until('choice focused', first);
  await editor.press(...shortcut);
  await until('back in editor', () => focused(code));

  // Opening Agent from a sidebar must leave the original field available for the return key.
  await page.click('.agent-button[aria-expanded="true"]');
  await page.waitForSelector(choice, { hidden: true });
  const search = '.search-view .search-widget textarea';
  const query = () => page.evaluate((s) => document.querySelector<HTMLTextAreaElement>(s)?.value ?? null, search);
  const beforeSearch = await text();
  const chooseSearch = async () => {
    await editor.command('workbench.action.findInFiles');
    await until('search focused', () => focused(search));
    await editor.press(process.platform === 'darwin' ? 'Meta' : 'Control', 'a');
    assert.ok(await focused(search));
    await page.keyboard.type('ab');
    await until('search has query', async () => (await query()) === 'ab' && await focused(search));
  };
  await chooseSearch();
  await editor.press(...shortcut);
  await page.keyboard.press('q');
  await page.waitForSelector(choice, { visible: true });
  assert.ok(await first());
  const during = await query();
  await editor.press(...shortcut);
  await page.keyboard.press('r');
  await until('return key received', async () => (await query()) === 'abr' || (await text()) !== beforeSearch);
  const result = { during, after: await query(), focused: await focused(search), unchanged: (await text()) === beforeSearch };
  console.log(width, 'sidebar return', result);
  assert.deepEqual(result, { during: 'ab', after: 'abr', focused: true, unchanged: true });
  assert.ok((await prompt()) === initial);

  // A deliberate click changes where the next round trip should return.
  await editor.press(...shortcut);
  await until('choice from search', first);
  await page.click(`${code} .view-line`);
  await until('editor chosen', () => focused(code));
  await editor.press(...shortcut);
  await until('choice from editor', first);
  await editor.press(...shortcut);
  await page.keyboard.press('z');
  await until('new key in editor', async () => (await letters()) === beforeSearch.length + 1);
  assert.ok(await focused(code));
  assert.equal(await query(), 'abr');

  // Focus on the view through VS Code. Returning must honor the last deliberate move.
  const chooseEditor = async () => {
    await page.click(`${code} .view-line`);
    await until('editor chosen', () => focused(code));
  };
  for (const close of [true, false]) {
    for (const toSearch of [false, true]) {
      await (toSearch ? chooseEditor() : chooseSearch());
      await editor.press(...shortcut);
      await until('first choice before moving', first);
      if (close) {
        await page.click('.agent-button[aria-expanded="true"]');
        await page.waitForSelector(choice, { hidden: true });
      }
      await (toSearch ? chooseSearch() : chooseEditor());
      const before = await text();
      assert.equal(await query(), 'ab');
      assert.ok(await focused(toSearch ? search : code));
      await editor.command('cauldron.agents.focus');
      await until('first choice after direct focus', first);
      await editor.press(...shortcut);
      await page.keyboard.press('r');
      await until('direct return key received', async () => (await query()) !== 'ab' || (await text()) !== before);
      const after = await text();
      const result = { search: await focused(search), editor: await focused(code), query: await query(), added: after.length - before.length };
      console.log(width, 'direct return', { close, toSearch, ...result });
      assert.deepEqual(result, { search: toSearch, editor: !toSearch, query: toSearch ? 'abr' : 'ab', added: toSearch ? 0 : 1 });
      assert.equal(after.replaceAll('r', ''), before.replaceAll('r', ''));
      assert.ok((await prompt()) === initial);
    }
  }

  // The title opens the same chooser. Showing it must not start a program.
  await page.click('.agent-button[aria-expanded="true"]');
  await page.waitForSelector(choice, { hidden: true });
  await chooseEditor();
  const beforeTitle = await text();
  const closed = '.agent-button[aria-expanded="false"]';
  assert.equal(await page.$eval(closed, (button) => button.textContent), 'Agent');
  await page.click(closed);
  await until('title focused the first choice', first);
  assert.equal(await page.$eval(choice, (button) => button.textContent), 'Claude Code');
  await page.keyboard.press('q');
  assert.ok(await first());
  assert.ok((await text()) === beforeTitle && (await prompt()) === initial);
  await editor.press(...shortcut);
  await page.keyboard.press('t');
  await until('back in the editor after title click', async () => (await focused(code)) && (await letters()) === beforeTitle.length + 1);
  console.log(width, 'title opened the chooser and returned to the editor');

  // Maximize the lower panel on the second pass to cover the case with no visible editor.
  for (const maximize of width === 1400 ? [false, true] : [false]) {
    assert.ok(await shown(choice));
    await page.click('.agent-button[aria-expanded="true"]');
    await page.waitForSelector(choice, { hidden: true });
    if (maximize) await editor.command('workbench.action.toggleMaximizedPanel');
    await page.click(`${shell} .xterm-screen`);
    await until('ordinary terminal focused', () => focused(shell));
    assert.equal(await shown(code), !maximize);
    const before = await prompt();
    assert.ok(before);
    await editor.press(...shortcut);
    await page.keyboard.press('x');
    await page.waitForSelector(choice, { visible: true });
    assert.ok(await first());
    assert.ok((await prompt()) === before);
    await editor.press(...shortcut);
    await until('back in ordinary terminal', () => focused(shell));
    await page.keyboard.press('p');
    await until('one new character in ordinary terminal', async () => (await prompt()) === before + 'p');
    console.log(width, 'terminal return', { maximize });
  }
}
