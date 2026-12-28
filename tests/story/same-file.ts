// Replacing a file must keep one whole copy, even when two Explorer roots show the same storage.
//   node tests/story/same-file.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { pack } from '../../machine/test/storage/tar.ts';
import { engineOf, run, start } from './containers.ts';

const editor = await openPage({ address: '', profile: process.env.QA_PROFILE });
const { page } = editor;
let engine = await engineOf(page);
const desk = (command: string) => run(engine, 'desk', command);
const picture = async (name: string) => {
  if (process.env.PICTURES) await editor.screenshot(join(process.env.PICTURES, name + '.png'));
};
const notes = { volume: 'notes' }, copy = { volume: 'copy' };
const contents = async (path: string) => new TextDecoder().decode(await engine.cauldron.files.read(copy, path));
let code = 0;
try {
  console.log(await editor.browser.version());
  await page.setViewport({ width: 1400, height: 1150 });
  // Keep cut and paste entirely inside this browser.
  await page.evaluate(() => {
    let items: ClipboardItem[] = [];
    Object.assign(navigator.clipboard, {
      write: async (next: ClipboardItem[]) => void (items = next),
      read: async () => items,
      writeText: async (text: string) => void (items = [new ClipboardItem({ 'text/plain': text })]),
      readText: async () => '',
    });
  });
  const settings = { Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'] };
  await start(engine, 'desk', { ...settings, HostConfig: { Binds: ['notes:/work', 'copy:/out'] } });
  await start(engine, 'archive', { ...settings, HostConfig: { Binds: ['notes:/again'] } });
  const first = (await engine.docker.containers.inspect('desk')).Id;
  const second = (await engine.docker.containers.inspect('archive')).Id;
  await desk('cd /work && echo "only copy" > today.txt && echo entry > week.txt && mkdir papers marker && echo signed > papers/one.txt && chmod 600 today.txt');
  await editor.command('cauldron.show', { view: 'volume', params: notes });
  const volume = await editor.webview('volume');
  const open = await volume.waitForSelector('::-p-aria([name="Open Files"][role="button"])');
  await picture('volume');
  await open!.click();
  await row('notes', 'today.txt');
  console.log('Open Files on the notes volume', await editor.trees());
  await editor.command('cauldron.openFiles', { container: first, path: '/work' });
  await editor.command('cauldron.openFiles', { container: second, path: '/again' });
  await checkCase('aliases', async () => {
    const inspect = () => desk('cd /work && stat -c "%i %a %s %n" today.txt week.txt papers/one.txt && cat today.txt week.txt papers/one.txt');
    const before = await inspect();
    console.log('before', before);
    const changes = (await engine.cauldron.files.changes(notes)).getReader();
    await changes.read();
    await checkCase('one-mount', async () => {
      await drag('one-mount', 'notes', 'today.txt', 'desk: /work');
      await dismiss(/same file/i);
    });
    await checkCase('two-mounts', async () => {
      await drag('two-mounts', 'desk: /work', 'week.txt', 'archive: /again');
      await dismiss(/same file/i);
    });
    await checkCase('folder', async () => {
      await drag('folder', 'notes', 'papers', 'archive: /again', 'papers');
      await dismiss(/itself|parent folder/i);
      await picture('folder-after');
    });
    // Seeing the marker after the three actions proves the watcher was live. A rename,
    // unlink, replacement or write in / or /papers would have shown up as well.
    await desk('touch /work/marker/done');
    const event = await changes.read();
    await changes.cancel();
    console.log('changed directories', event.value, 'after', await inspect());
    assert.deepEqual(event.value?.paths, ['/marker']);
    assert.equal(await inspect(), before);
  });
  await editor.command('cauldron.openFiles', { ...copy, path: '/' });
  await checkCase('cut-and-rename', async () => {
    await desk('echo ordinary > /work/control.txt && chmod 700 /work/control.txt');
    await select('notes', 'control.txt');
    await editor.command('filesExplorer.cut');
    await select('copy');
    await editor.command('filesExplorer.paste');
    await until('the move between two separate volumes', async () => (await contents('/control.txt').catch(() => '')) === 'ordinary\n');
    assert.equal(await desk('test ! -f /work/control.txt && stat -c %a /out/control.txt'), '700\n');
    await select('copy', 'control.txt');
    await editor.start('renameFile');
    await until('the new name', () => page.$('.explorer-folders-view input'));
    await editor.selectAll();
    await page.keyboard.type('renamed.txt');
    await page.keyboard.press('Enter');
    await until('the rename', async () => (await contents('/renamed.txt').catch(() => '')) === 'ordinary\n');
    console.log('Cut, paste and rename', await desk('ls -l /out && cat /out/renamed.txt'));
    await picture('moved');
  });
  await checkCase('many-api', () => replaceFolder(3000, 'API'));
  await checkCase('many', () => replaceFolder(3000, 'Explorer'));
  await checkCase('byte-names', async () => {
    // Decoding the first name as UTF-8 would give both files the same name.
    const names = 'raw=$(printf "item-\\377") && replacement=$(printf "item-\\357\\277\\275")';
    await desk(`mkdir /work/bytes /out/bytes && echo stale > /out/bytes/old && cd /work/bytes && ${names} &&
      echo signed > "$raw" && echo other > "$replacement" && ln -s "$raw" current && ln "$raw" twin`);
    const inspect = (root: string) => desk(`cd /${root}/bytes && ${names} &&
      test "$(stat -c %i "$raw")" = "$(stat -c %i twin)" &&
      readlink current | od -An -tx1 && cat "$raw" "$replacement" current twin`);
    const before = await inspect('work');
    assert.equal(before.trim(), '69 74 65 6d 2d ff 0a\nsigned\nother\nsigned\nsigned');
    await engine.cauldron.files.copy(notes, '/bytes', copy, '/bytes', { move: true, overwrite: true });
    assert.equal(await inspect('out'), before);
    await desk('test ! -e /work/bytes && test ! -e /out/bytes/old');
  });
  await checkCase('no-room', async () => {
    await desk('mkdir /out/tree && echo complete > /out/tree/new && echo saved > /out/direct.bin');
    await desk('echo previous > /out/month.bin && dd if=/dev/zero of=/work/month.bin bs=1M count=32 && ln /work/month.bin /work/direct.bin && mkdir /work/tree && ln /work/month.bin /work/tree/month.bin && sync');
    await smallQuota();
    for (const place of [notes, copy]) await editor.command('cauldron.openFiles', { ...place, path: '/' });
    const check = () => desk('sha256sum /work/month.bin /work/tree/month.bin /work/direct.bin && cat /out/month.bin /out/tree/new /out/direct.bin');
    const saved = await check();
    console.log('before the full disk', saved);
    for (const path of ['/direct.bin', '/tree']) {
      await checkCase('no-room' + path.replace('/', '-'), async () => {
        await assert.rejects(engine.cauldron.files.copy(notes, path, copy, path, { overwrite: true, move: true }), /no space|disk.*full/i);
        console.log('No space for', path, await check());
        assert.equal(await check(), saved);
      });
    }
    await checkCase('no-room-drag', async () => {
      await drag('no-room', 'notes', 'month.bin', 'copy');
      await dismiss(/no space|disk.*full/i);
      await picture('no-room-after');
      assert.equal(await check(), saved);
    });
    console.log('before reloading the tab', await check());
    await restart();
    assert.equal(await check(), saved);
    console.log('after reloading the tab', await check());
  });
} catch (error) {
  console.log(await editor.trees(), await editor.text('.monaco-dialog-box'), editor.log.slice(-6));
  await picture('failed');
  console.error(error);
  code = 1;
} finally {
  await editor.close();
}
process.exit(code);

// Report each failed action and keep checking the other independent replacements.
async function checkCase(name: string, action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    code = 1;
    console.error(name, error, await editor.trees(), await editor.text('.monaco-dialog-box'));
    await picture(name + '-failed');
  }
}

async function row(root: string, item?: string) {
  return until(item ?? root, async () => {
    const rows = await page.$$('.explorer-folders-view .monaco-list-row');
    const names = await Promise.all(rows.map((row) => row.evaluate((it) => it.querySelector('.label-name')?.textContent?.toLowerCase())));
    const at = names.indexOf(root);
    if (at < 0) return;
    if (!item) return rows[at];
    const index = names.indexOf(item, at + 1);
    if (index > at && !names.slice(at + 1, index).some(name => ['notes', 'copy', 'desk: /work', 'archive: /again'].includes(name ?? ''))) return rows[index];
  });
}

async function select(root: string, item?: string) {
  await (await row(root, item)).click({ button: 'right' });
  await until('the menu', () => page.$('.context-view .monaco-menu'));
  await page.keyboard.press('Escape');
  await until('the Explorer to get the focus back', () => page.evaluate(() => document.activeElement?.closest('.explorer-folders-view') !== null));
}

async function drag(title: string, root: string, item: string, to: string, below?: string) {
  await picture(title + '-before');
  // The Explorer recycles row elements when the file watcher adds new files. Find both
  // rows and their current positions in one snapshot, in list order.
  const [from, into] = await until('the two drag targets', () => page.$$eval('.explorer-folders-view .monaco-list-row', (rows, root, item, to, below) => {
    const label = (node: Element | null) => node?.closest('.monaco-list-row')?.querySelector('.label-name')?.textContent?.toLowerCase();
    rows.sort((a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index')));
    const names = rows.map(label);
    const point = (root: string, item?: string) => {
      const at = names.indexOf(root);
      if (at < 0) return;
      const found = item ? names.indexOf(item, at + 1) : at;
      if (found < at || names.slice(at + 1, found).some(name => ['notes', 'copy', 'desk: /work', 'archive: /again'].includes(name ?? ''))) return;
      const { x, y, width, height } = rows[found].getBoundingClientRect();
      const left = x + width / 2, top = y + height / 2;
      return { left, top, label: label(document.elementFromPoint(left, top)) };
    };
    const source = point(root, item), target = point(to, below);
    if (!source || !target) return;
    document.body.dataset.drag = '';
    document.body.dataset.drop = '';
    document.addEventListener('dragstart', event => {
      const data = event.dataTransfer!;
      document.body.dataset.drag = data.getData('ResourceURLs') || data.getData('text/uri-list') || data.getData('text/plain');
    }, { once: true });
    document.addEventListener('drop', event => {
      document.body.dataset.drop = label(event.target as Element) ?? 'outside the Explorer';
    }, { capture: true, once: true });
    return [source, target];
  }, root, item, to, below));
  console.log(title, 'row under pointer', from, into);
  assert.equal(from.label, item);
  assert.equal(into.label, below ?? to);
  await page.mouse.move(from.left, from.top);
  await page.mouse.down();
  // Start the drag inside this row before travelling to the other root.
  await page.mouse.move(from.left + 9, from.top, { steps: 3 });
  await page.mouse.move(into.left + 9, into.top, { steps: 12 });
  // A drop event can fire even when the list has not yet accepted the drag.
  await page.mouse.move(into.left, into.top, { steps: 4 });
  const accepted = await page.evaluate(({ left, top }) => {
    const row = document.elementFromPoint(left, top)?.closest('.monaco-list-row');
    return { label: row?.querySelector('.label-name')?.textContent?.toLowerCase(), accepted: row?.classList.contains('drop-target') };
  }, into);
  console.log(title, 'Explorer drag feedback', accepted);
  await page.mouse.up();
  const event = await page.evaluate(() => ({ source: document.body.dataset.drag, target: document.body.dataset.drop }));
  console.log(title, 'drag and drop', event);
  assert.ok(event.source?.includes(item), 'drag started on ' + item);
  assert.equal(event.target, below ?? to);
  assert.deepEqual(accepted, { label: below ?? to, accepted: true });
  await editor.clickInDialog('Move');
  if (!below) {
    await until('the replacement question', async () => (await editor.text('.monaco-dialog-box')).includes('Replace'));
    await picture(title + '-replace');
    const started = performance.now();
    await editor.clickInDialog('Replace');
    if (title === 'many') return started;
    await editor.command('workbench.files.action.refreshFilesExplorer');
    await picture(title + '-after');
  }
}

async function dismiss(reason: RegExp) {
  const text = await until('the error', async () => {
    const text = await editor.text('.monaco-dialog-box');
    return text.includes('OK') && text;
  });
  console.log(text);
  assert.match(text, reason);
  await editor.clickInDialog('OK');
}

async function restart() {
  // With the default settings the editor starts only after Resume.
  await page.reload();
  const resume = await page.waitForSelector('.cauldron-suspended-overlay[open] .cauldron-suspended-resume:not(:disabled)', { visible: true });
  assert.ok(resume);
  assert.equal(await resume.evaluate(button => button.textContent?.trim()), 'Resume');
  await resume.click();
  await editor.ready();
  engine = await engineOf(page);
  if (!(await engine.docker.containers.inspect('desk')).State.Running) await engine.docker.containers.start('desk');
}

/** Only this temporary profile gets a small virtual disk. */
async function smallQuota() {
  const used = (await engine.cauldron.kept()).used!;
  const size = used + (10 << 20);
  await page.evaluate(async size => {
    const top = await navigator.storage.getDirectory();
    const outer = await top.getDirectoryHandle('cauldron');
    const folder = await outer.getDirectoryHandle('machine');
    const output = await (await folder.getFileHandle('disk.json', { create: true })).createWritable();
    await output.write(JSON.stringify({ size, configured: true }));
    await output.close();
  }, size);
  await restart();
  const space = (await engine.cauldron.machine()).space!;
  console.log('test profile only', { size: space.size, used: space.used, free: space.free });
  assert.equal(space.configured, true);
  assert.equal(space.size, size);
  assert.ok(space.free! > 0 && space.free! < 32 << 20);
}

// Measure from clicking Replace until both sides have their final names. Compare the
// whole archive outside the timed interval, including every file's name and contents.
async function replaceFolder(count: number, by: 'Explorer' | 'API') {
  const files = engine.cauldron.files;
  const name = by === 'Explorer' ? 'bulk' : 'direct';
  const folder = '/' + name;
  for (const place of [notes, copy]) {
    const entries = Array.from({ length: count }, (_, i) => ({
      path: name + '/' + (place === notes ? 'current-' : 'old-') + i + '.txt',
      content: 'Entry ' + i + '\n',
    }));
    await files.unpack(place, '/', new Blob([pack(entries)]).stream());
  }
  const archive = async (place: typeof notes) =>
    Buffer.from(await new Response(await files.archive(place, folder) as BodyInit).arrayBuffer());
  const before = await archive(notes);
  assert.equal((await files.list(copy, folder)).length, count);
  const started = by === 'Explorer' ? await drag('many', 'notes', name, 'copy') : performance.now();
  if (by === 'API') await files.copy(notes, folder, copy, folder, { move: true, overwrite: true });
  assert.ok(started);
  await until('the source folder and both temporary names to be gone', async () => {
    const names = (await files.list(notes, '/')).map(file => file.name);
    if (names.includes(name) || names.some(name => name.startsWith('.cauldron-'))) return false;
    return !(await files.list(copy, '/')).some(file => file.name.startsWith('.cauldron-'));
  });
  const ms = performance.now() - started;
  console.log(by, 'Move and Replace across two volumes', { files: count, displaced: count, ms });
  assert.equal((await files.list(copy, folder)).length, count);
  const after = await archive(copy);
  assert.ok(after.equals(before), 'the whole archive matches');
  console.log('Verified every archived byte', after.length);
  await picture('many-' + by + '-after');
}
