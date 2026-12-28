// What the page says about closing it is true in the extension, where the engine does not end with the page.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Frame } from 'puppeteer-core';
import { eventually, PATIENCE, prefix } from '@cauldron/test-support';
import { click, closeWithEngine, openWithEngine, panel, rowWith, session, type } from './setup.ts';

const NAME = `${prefix}counts`;

before(() => openWithEngine());
after(closeWithEngine);

test('containers go on when the tab is closed, as the page says', { timeout: 4 * 60_000 }, async () => {
  await eventually('an empty list', () => panel.$eval('.containers', (list) => (list as HTMLElement).innerText.includes('No containers are running')).catch(() => false));
  await panel.click('summary');
  await type('Container name', NAME);
  // A second start would fail, so if it still runs at the end, it has never stopped.
  await type('Command', `sh -c '[ -e /started ] && exit 1; touch /started; exec sleep 100000'`);
  await type('Image', 'alpine:3.20.5');
  await click('Run');
  await rowWith('counts', /^running$/);

  await click('Open Editor');
  const target = await session.browser.waitForTarget((target) => target.url().endsWith('/editor.html'), { timeout: PATIENCE });
  const page = (await target.asPage())!;
  const note = await eventually('the restart policy for ' + NAME, async () => {
    for (const frame of page.frames() as Frame[]) {
      const line = await frame.$eval('[role="note"][aria-label="Container lifecycle"]', (element) => {
        const status = element.querySelector<HTMLElement>('span[data-tip]');
        return { text: status?.innerText, tip: status?.dataset.tip, description: status?.getAttribute('aria-description'), tabIndex: status?.tabIndex };
      }).catch(() => undefined);
      if (line?.text?.includes(NAME)) return line;
    }
  });
  assert.equal(note.text, `${NAME} · No restart policy`);
  assert.equal(note.tabIndex, 0);
  assert.match(note.tip ?? '', /^Until .+ exits$/);
  assert.equal(note.description, note.tip);
  await page.close();
  await new Promise((resolve) => setTimeout(resolve, 5000));
  await rowWith('counts', /^running$/);
  await click('Open Editor');
  await session.browser.waitForTarget((target) => target.url().endsWith('/editor.html'), { timeout: PATIENCE });
  await rowWith('counts', /^running$/);
});
