// The browser has only a part of one of Cauldron's own files, as after a power cut. The page has to notice that, load its
// files again and start, without a word and without losing what is saved.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/broken-files.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docker } from '../losses/cauldron.ts';
import { inPage } from '../losses/page.ts';

const own = mkdtempSync(join(tmpdir(), 'broken-files-'));
const folder = join(own, 'page');
execFileSync('cp', ['-R', join(import.meta.dirname, '../../editor/dist/web'), folder]);
const page = await inPage({ profile: join(own, 'profile'), socket: join(own, 'socket'), folder, ...(process.env.CAULDRON_CHROME && { browser: process.env.CAULDRON_CHROME }) });
const inVolume = (command: string) => docker(page, ['run', '--rm', '-v', 'mine:/data', 'alpine:3.22', 'sh', '-c', command]);
try {
  await page.start();
  await inVolume('echo work > /data/file && sync');
  for (const name of ['machine/babayaga.wasm', 'index.html']) {
    const file = join(folder, name);
    const whole = readFileSync(file);
    // An entry script that is not there stands for one that does not load.
    if (name === 'index.html') writeFileSync(file, whole.toString().replace(/src="([^"]*main[^"]*|[^"]*index[^"]*)\.js"/, 'src="./gone.js"'));
    else truncateSync(file, whole.length >> 1);
    assert.notDeepEqual(readFileSync(file), whole, `${name} is still whole`);
    let asked = 0;
    page.page.on('request', (request) => {
      if (!request.url().endsWith('/fresh-files')) return;
      asked++;
      writeFileSync(file, whole);
    });
    await page.end('left');
    await page.page.evaluate(() => {}); // The tab is still there.
    const begin = performance.now();
    await page.start();
    assert.equal((await inVolume('cat /data/file')).trim(), 'work');
    assert.equal(asked, 1, `${name}: the page has asked ${asked} times`);
    console.log(`${name} was broken, and Cauldron was there ${((performance.now() - begin) / 1000).toFixed(1)} s later`);
    page.page.removeAllListeners('request');
    // It only does this once in a minute.
    await page.page.evaluate(() => sessionStorage.clear());
  }
} finally {
  await page.end('killed');
  await page.close();
  rmSync(own, { recursive: true, force: true });
}
process.exit(0);
