import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnsiReader } from './ansi.ts';
import { LogLines, LogRows, markStates, pattern, type Search } from './logs.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
const add = (logs: LogLines, text: string, stream: 'stdout' | 'stderr' = 'stdout') => logs.add({ stream, data: bytes(text) });
const texts = (logs: LogLines) => logs.lines.map(({ text }) => text);
const search = (text: string, more: Partial<Search> = {}) => pattern({ text, regex: false, matchCase: false, ...more })!;

test('colors become spans, and the text is without them', () => {
  const ansi = new AnsiReader();
  assert.deepEqual(ansi.read('plain'), { text: 'plain', spans: undefined });
  assert.deepEqual(ansi.read('\x1b[32mINFO\x1b[0m:     Started'), {
    text: 'INFO:     Started',
    spans: [
      { at: 0, style: { color: 'var(--vscode-terminal-ansiGreen)' } },
      { at: 4, style: {} },
    ],
  });
  assert.deepEqual(ansi.read('\x1b[1;91;48;5;196mx\x1b[22my\x1b[m').spans, [
    { at: 0, style: { bold: true, color: 'var(--vscode-terminal-ansiBrightRed)', background: 'rgb(255 0 0)' } },
    { at: 1, style: { color: 'var(--vscode-terminal-ansiBrightRed)', background: 'rgb(255 0 0)' } },
  ]);
  assert.deepEqual(ansi.read('\x1b[38;2;1;2;3ma\x1b[38:2::4:5:6mb\x1b[0m').spans?.map(({ style }) => style.color), ['rgb(1 2 3)', 'rgb(4 5 6)']);
});

test('a color goes on in the next line until something ends it', () => {
  const ansi = new AnsiReader();
  ansi.read('\x1b[31mTraceback:');
  assert.deepEqual(ansi.read('  File "app.py"').spans, [{ at: 0, style: { color: 'var(--vscode-terminal-ansiRed)' } }]);
  assert.equal(ansi.read('\x1b[0mdone').spans, undefined);
});

test('what sets a title, rings the bell or hides the cursor is left out', () => {
  assert.equal(new AnsiReader().read('\x1b[2K\x1b[1Ga\x1b]0;title\x07b\x1b(B\x07c\x1b[?25l').text, 'abc');
});

test('a line is what a terminal shows after everything that was written over', () => {
  const read = (text: string) => new AnsiReader().read(text);
  // From `docker logs`: somebody has typed into the shell of Alpine, with backspace and arrow keys.
  assert.equal(read('/ # \x1b[6n\r/ # \x1b[Jecho hi\r').text, '/ # echo hi');
  assert.equal(read('/ # \x1b[6nls /xx\b\x1b[J\b\x1b[Jbin | head -3\r').text, '/ # ls /bin | head -3');
  assert.equal(read('no line break/ # \x1b[6ncat /ab\b\bxab\b\b^C\r').text, 'no line break/ # cat /x^C');
  // Bash inserts and deletes letters, and jumps.
  assert.equal(read('$ echo bc\x1b[2D\x1b[1@a\x1b[C\x1b[C!').text, '$ echo abc!');
  assert.equal(read('$ abcd\x1b[3D\x1b[2P').text, '$ ad');
  assert.equal(read('ab\x1b[2C|\r\x1b[31mX').text, 'Xb  |');
  assert.deepEqual(read('\x1b[32mgood\x1b[0m\r\x1b[31mbad').spans?.map(({ at, style }) => [at, style.color]), [
    [0, 'var(--vscode-terminal-ansiRed)'],
    [3, 'var(--vscode-terminal-ansiGreen)'],
  ]);
});

test('a line without an end is there too, and changes until it has one', () => {
  const logs = new LogLines();
  const rows = new LogRows(logs, { columns: 10 });
  const look = () => {
    rows.update();
    return rows.shown.map(({ number, text }) => [number, text]);
  };
  add(logs, '2026-12-23T14:02:31Z ready\n2026-12-23T14:02:32Z \x1b[31m/ # ');
  assert.deepEqual(look(), [[0, 'ready'], [1, '/ # ']]);
  add(logs, 'echo a long word');
  assert.deepEqual(look(), [[0, 'ready'], [1, '/ # echo a long word']]);
  assert.equal(rows.rows, 3);
  add(logs, 'oops', 'stderr');
  assert.deepEqual(look().at(-1), [2, 'oops']);
  add(logs, '\b\b\b\bpage\r\n2026-12-23T14:02:33Z next\r\n');
  assert.deepEqual(look(), [[0, 'ready'], [1, '/ # echo a long page'], [2, 'next'], [3, 'oops']]);
  assert.deepEqual(logs.lines.map(({ spans }) => spans?.length), [undefined, 1, 1]);
  assert.equal(rows.rows, 5);
  logs.end();
  assert.deepEqual(look().length, 4);
});

test('a progress bar in one endless line does not fill the memory', () => {
  const logs = new LogLines();
  add(logs, '2026-12-23T14:02:31Z ');
  for (let i = 0; i <= 200_000; i++) add(logs, `\r${i} of 200000`);
  assert.deepEqual(logs.unfinished.map(({ text, time }) => [text, time]), [['200000 of 200000', Date.parse('2026-12-23T14:02:31Z')]]);
});

test('chunks become lines with their times, wherever they are cut', () => {
  const logs = new LogLines();
  const all = '2026-12-23T14:02:31.123456789Z first ä\n2026-12-23T14:02:32Z second\r\n2026-12-23T15:02:33.5+01:00 third';
  for (const byte of bytes(all)) logs.add({ stream: 'stdout', data: new Uint8Array([byte]) });
  assert.deepEqual(texts(logs), ['first ä', 'second']);
  assert.deepEqual(logs.unfinished.map(({ text }) => text), ['third']);
  logs.end();
  assert.deepEqual(texts(logs), ['first ä', 'second', 'third']);
  assert.deepEqual(logs.lines.map(({ time }) => new Date(time!).toISOString()), ['2026-12-23T14:02:31.123Z', '2026-12-23T14:02:32.000Z', '2026-12-23T14:02:33.500Z']);
});

test('both outputs keep apart, and progress bars only show how they ended', () => {
  const logs = new LogLines();
  add(logs, 'half ');
  add(logs, 'oops\n', 'stderr');
  add(logs, 'a line\n10%\r50%\r100%\r\na\tb\n');
  assert.deepEqual(logs.lines.map(({ text, stderr }) => [text, stderr]), [['oops', true], ['half a line', false], ['100%', false], ['a       b', false]]);
});

test('after a restart, nothing comes twice, and a line says what happened', () => {
  const logs = new LogLines();
  const stamp = (second: number) => `2026-12-23T14:02:0${second}.000000000Z`;
  const at = (second: number) => Date.parse(stamp(second));
  logs.mark('start', at(1), 'Started');
  add(logs, `${stamp(0)} old run\n${stamp(2)} hello\n${stamp(3)} bye\n`);
  logs.end();
  logs.mark('start', at(1), 'Started');
  logs.mark('exit', at(4), 'Exited');
  logs.mark('start', at(5), 'Started');
  assert.equal(logs.newest, at(5));
  add(logs, `${stamp(3)} bye\n${stamp(6)} hello again\n`);
  assert.deepEqual(texts(logs), ['old run', 'Started', 'hello', 'bye', 'Exited', 'Started', 'hello again']);
  assert.deepEqual(logs.lines.map(({ number }) => number), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(new LogRows(logs, { filter: search('e') }).shown.map(({ text }) => text), ['hello', 'bye', 'hello again']);
});

test('a line from the millisecond of the start is not before it', () => {
  const logs = new LogLines();
  add(logs, '2026-12-23T14:02:31.123456789Z good morning\n');
  logs.end();
  const State = { StartedAt: '2026-12-23T14:02:31.123Z', FinishedAt: '2026-12-23T14:02:31.1236Z', Running: false, ExitCode: 3 };
  markStates(logs, { State } as Parameters<typeof markStates>[1]);
  assert.deepEqual(texts(logs), ['good morning', 'Exited with code 3']);
});

test('a program that ends right after its last line has ended too', () => {
  const logs = new LogLines();
  add(logs, '2026-12-23T14:02:31.123456789Z bye\n');
  logs.end();
  // Only the parts of a millisecond are different.
  const State = { StartedAt: '2026-12-23T14:02:31Z', FinishedAt: '2026-12-23T14:02:31.1236Z', Running: false, ExitCode: 1 };
  for (let i = 0; i < 2; i++) markStates(logs, { State } as Parameters<typeof markStates>[1]);
  assert.deepEqual(texts(logs), ['bye', 'Exited with code 1']);
});

test('rows are correct for wrapped, wide and filtered lines, also when more come', () => {
  const logs = new LogLines();
  add(logs, `${'x'.repeat(25)}\n\nERROR one\n日本語\n`);
  const all = new LogRows(logs, { columns: 10 });
  assert.equal(all.rows, 3 + 1 + 1 + 1);
  assert.deepEqual([0, 2, 3, 4, 5].map((row) => all.at(row)), [0, 0, 1, 2, 3]);
  const errors = new LogRows(logs, { columns: 5, filter: search('error') });
  add(logs, 'error two\nfine\n');
  all.update();
  errors.update();
  assert.equal(all.rows, 8);
  assert.deepEqual(errors.shown.map(({ text }) => text), ['ERROR one', 'error two']);
  assert.equal(errors.rows, 4);
  assert.equal(new LogRows(logs, { columns: 5, filter: search('ERROR', { matchCase: true }) }).shown.length, 1);
  assert.equal(new LogRows(logs, { filter: search('^error (one|two)$', { regex: true }) }).shown.length, 2);
  assert.throws(() => search('(', { regex: true }));
});

test('a program that never stops talking does not fill the memory', () => {
  const logs = new LogLines();
  const rows = new LogRows(logs);
  for (let i = 0; i < 30; i++) add(logs, Array.from({ length: 5000 }, (_, line) => `line ${i * 5000 + line}\n`).join(''));
  rows.update();
  assert.ok(logs.lines.length <= 100_000);
  assert.equal(logs.lines.at(-1)!.text, 'line 149999');
  assert.equal(logs.dropped + logs.lines.length, 150_000);
  assert.equal(rows.rows, logs.lines.length);
  const before = rows.gone;
  for (let i = 0; i < 12; i++) add(logs, 'more\n'.repeat(5000));
  rows.update();
  assert.ok(rows.gone > before);
  assert.equal(rows.rows, logs.lines.length);
  assert.equal(rows.shown[0], logs.lines[0]);
});
