// Deleting a folder with a mounted volume cannot leave half the folder behind.
//   node tests/story/remove-mounted.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { engineOf, run, start } from './containers.ts';

const editor = await openPage({ address: '', profile: process.env.QA_PROFILE });
const { page } = editor;
const picture = async (name: string) => {
  if (process.env.PICTURES) await editor.screenshot(join(process.env.PICTURES, name + '.png'));
};
let code = 0;
try {
  console.log(await editor.browser.version());
  await page.setViewport({ width: 1200, height: 920 });
  const engine = await engineOf(page);
  const settings = { Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'] };
  await start(engine, 'author', { ...settings, HostConfig: { Binds: ['desk:/work'] } });
  await run(engine, 'author', 'cd /work && mkdir srv plain marker && echo before > srv/aaa && mkdir srv/notes && echo after > srv/zzz && echo remove > plain/item && ln -s srv shortcut');
  await start(engine, 'reader', { ...settings, HostConfig: { Binds: ['desk:/work', 'notes:/work/srv/notes'] } });
  await run(engine, 'reader', 'echo mounted > /work/srv/notes/saved');
  const { Id: container } = await engine.docker.containers.inspect('reader');
  const place = { container };
  const { files } = engine.cauldron;
  const inspect = () => run(engine, 'reader', 'cd /work/srv && (stat -c "%i %s %a %n" aaa notes/saved zzz; cat aaa notes/saved zzz || true) 2>&1');
  const before = await inspect();
  console.log('before', before);
  assert.ok(before.endsWith('before\nmounted\nafter\n'));
  await editor.command('cauldron.openFiles', { container, path: '/work' });
  const row = await until('the parent of the mounted volume', async () => {
    for (const row of await page.$$('.explorer-folders-view .monaco-list-row')) {
      if (await row.evaluate(element => element.querySelector('.label-name')?.textContent === 'srv')) return row;
    }
  });
  await row.click({ button: 'right' });
  await until('the menu', () => page.$('.context-view .monaco-menu'));
  await page.keyboard.press('Escape');
  await until('the Explorer to get the focus back', () => page.evaluate(() => !!document.activeElement?.closest('.explorer-folders-view')));
  const changes = (await files.changes({ volume: 'desk' })).getReader();
  await changes.read();
  await editor.start('deleteFile');
  await until('the delete confirmation for srv', async () => (await editor.text('.monaco-dialog-box')).includes('srv'));
  await picture('confirm-removal');
  await editor.clickInDialog('Delete');
  const message = await until('the reason deletion failed', async () => {
    const text = await editor.text('.monaco-dialog-box');
    if (text.includes('Retry')) return text;
  });
  console.log('reason', message);
  await picture('removal-refused');
  const after = await inspect();
  console.log('after the failed deletion', after);
  await editor.clickInDialog('Cancel');
  // The marker shows the watch was live. A partial deletion also reports /srv.
  await run(engine, 'author', 'touch /work/marker/done');
  const event = await changes.read();
  await changes.cancel();
  console.log('changed directories', event.value);
  assert.equal(after, before);
  assert.deepEqual(event.value?.paths, ['/marker']);
  assert.match(message, /mount/i);
  await files.remove(place, '/work/plain', { checkMounts: true });
  await files.remove(place, '/work/shortcut', { checkMounts: true });
  const names = (await files.list(place, '/work')).map(item => item.name);
  console.log('after removing an ordinary folder and the link', names);
  assert.deepEqual(names, ['marker', 'srv']);
  assert.equal(await inspect(), before);
} catch (error) {
  console.error(error, await editor.text('.monaco-dialog-box'), await editor.trees());
  await picture('removal-failed');
  code = 1;
} finally {
  await editor.close();
}
process.exit(code);
