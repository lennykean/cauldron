import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cauldronServer } from '../src/cauldron.ts';
import { Marks, type Answer } from '../src/marks.ts';
import type { McpServer } from '../src/mcp.ts';
import { FakeEditor } from './fake-editor.ts';

const PATH = '/work/cart.ts';
const CODE = ['one', 'two', 'three', 'four'];

/** Marks at the second and the fourth line. */
function some(): Marks {
  const marks = new Marks(() => {});
  marks.add(answer('a', 1, 3));
  return marks;
}

const answer = (session: string, ...lines: number[]): Omit<Answer, 'id'> => ({
  session, agent: 'Claude Code', title: 'The total', time: 0,
  marks: lines.map((line, i) => ({ number: i + 1, path: PATH, line, text: `text ${i + 1}`, code: CODE[line]! })),
});
const where = (marks: Marks) => marks.answers.flatMap((one) => one.marks.map(({ number, line }) => `${number}:${line}`)).join(' ');
const at = (line: number, character = 0) => ({ line, character });

test('marks move with their line', () => {
  const marks = some();
  marks.follow(PATH, [{ start: at(2), end: at(2), text: 'new\nnew\n' }], ['one', 'two', 'new', 'new', 'three', 'four']);
  assert.equal(where(marks), '1:1 2:5');
  marks.follow(PATH, [{ start: at(0), end: at(1), text: '' }], ['two', 'new', 'new', 'three', 'four']);
  assert.equal(where(marks), '1:0 2:4');
  marks.follow(PATH, [{ start: at(0, 3), end: at(0, 3), text: '\n' }], ['two', '', 'new', 'new', 'three', 'four']);
  assert.equal(where(marks), '1:0 2:5', 'a new line after it changes nothing about it');
  marks.follow('/work/other.ts', [{ start: at(0), end: at(0), text: '\n' }], ['']);
  assert.equal(where(marks), '1:0 2:5');
});

test('a mark goes when its line changes, and the others keep their number', () => {
  const marks = some();
  marks.follow(PATH, [{ start: at(1), end: at(1), text: 'x' }], ['one', 'xtwo', 'three', 'four']);
  assert.equal(where(marks), '2:3');
  marks.follow(PATH, [{ start: at(3, 0), end: at(3, 4), text: '' }], ['one', 'xtwo', 'three', '']);
  assert.equal(marks.answers.length, 0);
  assert.equal(marks.shown, undefined);
});

test('a file that was written again keeps the marks of lines that are still there', () => {
  const marks = some();
  marks.follow(PATH, [{ start: at(0), end: at(3, 4), text: 'zero\none\ntwo\nthree' }], ['zero', 'one', 'two', 'three']);
  assert.equal(where(marks), '1:2');
  marks.look(PATH, ['two']);
  assert.equal(where(marks), '1:0');
});

test('the numbers of one answer are in the code, and people walk through them', () => {
  const marks = some();
  marks.add(answer('b', 0, 2));
  assert.deepEqual([marks.shown?.session, marks.answers.length], ['b', 2]);
  const walk = (by: 1 | -1) => {
    const mark = marks.step(by)!;
    marks.goTo(marks.shown!, mark);
    return mark.number;
  };
  assert.deepEqual([walk(1), walk(1), walk(1), walk(-1)], [1, 2, 1, 2]);
  marks.keep((_mark, { session }) => session !== 'b');
  assert.deepEqual([marks.shown, marks.current, where(marks)], [undefined, undefined, '1:1 2:3']);
  assert.equal(marks.step(1)?.number, 1, 'the others are still there for those who ask');
});

async function call(server: McpServer, name: string, input: object): Promise<{ text: string; isError?: boolean }> {
  const body = new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }));
  const response = await server.answerRequest({ method: 'POST', path: '/mcp', headers: [], body, signal: new AbortController().signal } as never);
  const { result } = (await response.json()) as { result: { content: { text: string }[]; isError?: boolean } };
  return { text: result.content[0]!.text, ...(result.isError && { isError: true }) };
}

test('an agent sees nothing of the editor if the person has taken that back', async () => {
  const marks = new Marks(() => {});
  const server = cauldronServer(new FakeEditor(), { id: 'a', agent: 'Claude Code' }, (one) => marks.add(one), undefined, () => Promise.reject(new Error('Agents may not see the editor of shop.')));
  for (const [tool, input] of [['look_at_editor', {}], ['read_problems', {}], ['show_marks', { title: '', marks: [{ path: PATH, line: 1, text: '' }] }]] as const) {
    assert.deepEqual(await call(server, tool, input), { text: 'Agents may not see the editor of shop.', isError: true });
  }
  assert.equal(marks.answers.length, 0);
});

test('an agent sees the editor, and points at lines', async () => {
  const editor = new FakeEditor();
  editor.contents[PATH] = CODE.join('\n');
  const marks = new Marks(() => {});
  const server = cauldronServer(editor, { id: 'a', agent: 'Claude Code' }, (one) => marks.add(one));
  assert.equal((await call(server, 'look_at_editor', {})).text, 'No file is in front.');
  editor.select(PATH, 1, 'two');
  assert.equal((await call(server, 'look_at_editor', {})).text, `${PATH} is in front. It has 4 lines. On the screen:\n\n1\tone\n2\ttwo\n3\tthree\n4\tfour\n\nSelected, from line 2 to line 2:\ntwo`);

  assert.equal((await call(server, 'read_problems', {})).text, 'The editor has found no problems.');
  editor.found = [{ path: PATH, start: at(2, 4), end: at(2, 5), message: 'Not a number', severity: 'error', source: 'ts', code: '2322' }];
  assert.equal((await call(server, 'read_problems', { path: 'cart.ts' })).text, `${PATH}:3:5: error: Not a number (ts 2322)`);

  const shown = await call(server, 'show_marks', { title: 'The  total', marks: [{ path: 'cart.ts', line: 4, text: 'keeps\nthe old one' }, { path: PATH, line: 1, text: 'b' }] });
  assert.equal(shown.text, `The person can see them now:\n1. ${PATH}:4: four\n2. ${PATH}:1: one`);
  assert.deepEqual(marks.shown?.marks[0], { number: 1, path: PATH, line: 3, text: 'keeps the old one', code: 'four' });
  assert.equal(marks.shown?.title, 'The total');

  for (const [mark, text] of [
    [{ path: 'cart.ts', line: 5, text: '' }, `Mark 1: ${PATH} has only 4 lines, and not 5`],
    [{ path: 'missing.ts', line: 1, text: '' }, 'Mark 1: there is no file /work/missing.ts'],
  ] as const) assert.deepEqual(await call(server, 'show_marks', { title: '', marks: [mark] }), { text, isError: true });
  assert.equal(marks.answers.length, 1, 'a wrong call leaves the marks as they are');
});

test('a background answer waits in the list and leaves the current mark in place', () => {
  const marks = some();
  const active = marks.shown!;
  const current = active.marks[0]!;
  marks.goTo(active, current);
  for (let i = 0; i < 21; i++) {
    marks.add(answer('other', 0), 'a');
    assert.equal(marks.shown, active);
    assert.equal(marks.current, current);
  }
  assert.equal(marks.answers.length, 20, 'older answers still go');
  marks.show(marks.answers[0]!.id);
  assert.equal(marks.shown?.session, 'other');
  assert.equal(marks.current, undefined);
  marks.add(answer('a', 1), 'a');
  assert.equal(marks.shown?.session, 'a');
  assert.equal(marks.shown, marks.answers[0]);
});

test('a new answer from the same session waits in the list while the box is busy', () => {
  const marks = some();
  const active = marks.shown!;
  const current = active.marks[0]!;
  marks.goTo(active, current);
  marks.add(answer('a', 0, 2), 'a', true);
  assert.equal(marks.shown, active);
  assert.equal(marks.current, current);
  assert.equal(marks.answers.length, 2);
  assert.notEqual(marks.answers[0], active);
});

test('without marks in front, a background answer stays in the list until opened', () => {
  const marks = new Marks(() => {});
  marks.add(answer('other', 2), 'a');
  assert.equal(marks.shown, undefined);
  assert.equal(marks.answers.length, 1);
  marks.show(marks.answers[0]!.id);
  marks.goTo(marks.shown!, marks.step(1)!);
  marks.close();
  assert.equal(marks.current, undefined);
  assert.equal(marks.shown, marks.answers[0], 'closing the box keeps its numbers');
});

test('a busy mark survives line change, line deletion, full rewrite, and file deletion until sent or closed', () => {
  const openBusy = () => {
    const marks = some();
    const first = marks.shown!.marks[0]!;
    marks.goTo(marks.shown!, first);
    return { marks, first };
  };

  // 1. Line changed: stays while busy, then drops on close().
  {
    const { marks, first } = openBusy();
    marks.follow(PATH, [{ start: at(1, 0), end: at(1, 3), text: 'TWO' }], ['one', 'TWO', 'three', 'four'], true);
    assert.equal(marks.current, first);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [1, 2]);
    marks.close();
    assert.equal(marks.current, undefined);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [2]);
  }

  // 2. Line deleted: stays while busy, then drops on finishBusy() (after sending).
  {
    const { marks, first } = openBusy();
    marks.follow(PATH, [{ start: at(1, 0), end: at(2, 0), text: '' }], ['one', 'three', 'four'], true);
    assert.equal(marks.current, first);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [1, 2]);
    marks.finishBusy();
    assert.equal(marks.current, undefined);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [2]);
  }

  // 3. File rewritten as a whole (look): non-current marks drop right away; busy mark stays until finishBusy().
  {
    const { marks, first } = openBusy();
    marks.look(PATH, ['brand new file'], true);
    assert.equal(marks.current, first);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [1]);
    marks.finishBusy();
    assert.equal(marks.current, undefined);
    assert.equal(marks.answers.length, 0);
  }

  // 4. File deleted (removeFile): non-current marks drop right away; busy mark stays until close().
  {
    const { marks, first } = openBusy();
    marks.removeFile(PATH, true);
    assert.equal(marks.current, first);
    assert.deepEqual(marks.shown?.marks.map(({ number }) => number), [1]);
    marks.close();
    assert.equal(marks.current, undefined);
    assert.equal(marks.answers.length, 0);
  }

  // When not busy, removeFile drops all marks immediately.
  {
    const { marks } = openBusy();
    marks.removeFile(PATH, false);
    assert.equal(marks.current, undefined);
    assert.equal(marks.answers.length, 0);
  }
});

test('a stale busy mark keeps moving with its line and stays within the file', () => {
  const busy = (line: number, code: string) => {
    const marks = new Marks(() => {});
    marks.add({ session: 's', agent: 'A', title: 't', time: 1, marks: [{ number: 1, path: '/f', line, text: 'x', code }] });
    marks.goTo(marks.answers[0]!, marks.answers[0]!.marks[0]!);
    return marks;
  };

  // Line changes, then two lines come above it: mark moves from 2 to 4.
  {
    const marks = busy(2, 'c');
    marks.follow('/f', [{ start: at(2, 0), end: at(2, 1), text: 'C' }], ['a', 'b', 'C', 'd'], true);
    marks.follow('/f', [{ start: at(0, 0), end: at(0, 0), text: 'x\ny\n' }], ['x', 'y', 'a', 'b', 'C', 'd'], true);
    assert.equal(marks.current?.line, 4);
  }

  // Two lines come above it and the marked line changes in one edit.
  {
    const marks = busy(2, 'c');
    marks.follow('/f', [{ start: at(2, 0), end: at(2, 1), text: 'C' }, { start: at(0, 0), end: at(0, 0), text: 'x\ny\n' }], ['x', 'y', 'a', 'b', 'C', 'd'], true);
    assert.equal(marks.current?.line, 4);
  }

  // The line comes back as it was: the mark is true again and survives finishBusy.
  {
    const marks = busy(2, 'c');
    marks.follow('/f', [{ start: at(2, 0), end: at(2, 1), text: 'C' }], ['a', 'b', 'C', 'd'], true);
    marks.follow('/f', [{ start: at(2, 0), end: at(2, 1), text: 'c' }], ['a', 'b', 'c', 'd'], true);
    marks.finishBusy();
    assert.equal(marks.current?.line, 2);
  }

  // The file gets shorter than the line: the mark clamps inside the file.
  {
    const marks = busy(3, 'd');
    marks.look('/f', ['a'], true);
    assert.equal(marks.current?.line, 0);
  }
});
