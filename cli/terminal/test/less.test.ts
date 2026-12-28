// Runs GNU less 710 in our kernel on a real virtual terminal (@xterm/headless).
// Checks what BusyBox's less broke: ANSI colors with -R, short output with LESS=FRX (no ~),
// UTF-8 without LANG, paging/search/quit on long output, and the bundled license.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { open } from './open.ts';

const folder = process.env.LESS_DIR ?? execFileSync('sh', [resolve(import.meta.dirname, '../../tools/less/programs.sh')], { encoding: 'utf8' }).trim();
const less = readFileSync(`${folder}/bin/less`);
const license = readFileSync(`${folder}/share/licenses/less/LICENSE`);
const files = {
  '/opt/cauldron/bin/less': { content: less, mode: 0o755 },
  '/opt/cauldron/share/licenses/less/LICENSE': { content: license, mode: 0o644 },
  '/usr/bin/less': { link: '/opt/cauldron/bin/less' },
};

test('reports GNU less 710 and ships its license', async () => {
  assert.match(license.toString('utf8'), /Less License/i);
  await using screen = await open(files);
  await screen.prompt();
  const [first] = await screen.run('less --version | head -n 1');
  assert.match(first ?? '', /^less 710\b/);
  const head = await screen.run('head -n 3 /opt/cauldron/share/licenses/less/LICENSE');
  assert.match(head.join('\n'), /Less License/i);
});

test('keeps ANSI colors of git diff with -R and does not fill short output with ~ under LESS=FRX', async () => {
  await using screen = await open(files);
  await screen.prompt();
  // Short 1-line output as `git branch` sends to LESS=FRX less: exits at once, no `~` lines.
  const branch = await screen.run("printf '* \\033[32mmain\\033[m\\n' | LESS=FRX less");
  assert.deepEqual(branch, ['* main']);
  assert.ok(!screen.lines.some((line) => line === '~'), `unexpected ~ lines: ${JSON.stringify(screen.lines)}`);
  assert.notEqual(screen.colorOf('main'), -1, 'expected green color to survive less -R');

  // Colored diff lines piped through LESS=FRX less keep red/green attributes (keep command < 80 cols).
  await screen.run("printf '\\033[31m-old\\033[m\\n\\033[32m+new\\033[m\\n' > /tmp/diff");
  const diff = await screen.run('cat /tmp/diff | LESS=FRX less');
  assert.deepEqual(diff, ['-old', '+new']);
  assert.ok(!screen.lines.some((line) => line === '~'), `unexpected ~ lines: ${JSON.stringify(screen.lines)}`);
  assert.notEqual(screen.colorOf('-old'), -1, 'expected red diff line color to survive less -R');
  assert.notEqual(screen.colorOf('+new'), -1, 'expected green diff line color to survive less -R');
});

test('shows UTF-8 text without LANG set', async () => {
  await using screen = await open({
    ...files,
    '/tmp/utf8': { content: Buffer.from('Grüße, żółć, 日本語, 🎉\n', 'utf8'), mode: 0o644 },
  });
  await screen.prompt();
  const lines = await screen.run('env -u LANG -u LC_ALL -u LC_CTYPE LESS=FRX less /tmp/utf8');
  assert.deepEqual(lines, ['Grüße, żółć, 日本語, 🎉']);
});

test('pages, jumps, searches, and quits cleanly on long output', async () => {
  await using screen = await open(files);
  await screen.prompt();
  screen.type('seq 100 | less\r');
  await screen.until(({ lines }) => lines[0] === '1' && lines.includes('20'), 'first page of seq 100');
  screen.type('G');
  await screen.until(({ lines }) => lines.includes('100'), 'end of seq 100');
  screen.type('g');
  await screen.until(({ lines }) => lines[0] === '1', 'back to start');
  screen.type('/50\r');
  await screen.until(({ lines }) => lines[0] === '50', 'search result 50');
  screen.type('q');
  await screen.prompt();
  assert.deepEqual(await screen.run('echo back'), ['back']);
});
