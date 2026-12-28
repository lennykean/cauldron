// Types into a shell, on real Linux in Alpine and in our terminal, and compares the screens
// after each step. Both have the same release of BusyBox.
//
//   node cli/terminal/test/sessions.ts             all of them
//   node cli/terminal/test/sessions.ts history     those with "history" in their name
//   node cli/terminal/test/sessions.ts --record    asks Alpine again, in Docker
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { limitThisScript } from '../../../tools/limit.ts';
import { image } from './container.ts';
import { Screen } from './screen.ts';

const ALPINE = '127.0.0.1:5001/library/alpine:3.25.1';
/**
 * Both start with the same files. The first prompt is not at the top of the screen, because BusyBox loses what
 * somebody types right after a prompt of four characters there: it takes the terminal's answer for a key.
 */
const SETUP = `mkdir -p '/t/a b' /t/folder/deep && cd /t && echo hello > folder/hello && touch one.txt two.txt twenty.txt 'a b/c d' &&
  echo ready; exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin HOME=/t TERM=xterm sh -i`;

const [LEFT, RIGHT, UP, DOWN, HOME, END, DELETE] = ['D', 'C', 'A', 'B', 'H', 'F', '3~'].map((key) => `\x1b[${key}`);
const ctrl = (letter: string) => String.fromCharCode(letter.charCodeAt(0) & 0x1f);
const alt = (letter: string) => `\x1b${letter}`;
const ENTER = '\r';
const TAB = '\t';
const BACKSPACE = '\x7f';

/** What is typed, step by step. */
const SESSIONS: Record<string, string[]> = {
  'edit: move and insert': [
    'echo one three', LEFT.repeat(5), 'two ', HOME, RIGHT.repeat(5), DELETE, 'O', END, BACKSPACE.repeat(2), '!', ENTER,
  ],
  'edit: whole words and lines': [
    'echo aaa bbb ccc', ctrl('W'), alt('b'), alt('d'), ctrl('A'), 'x', ctrl('E'), 'y', alt('b'), ctrl('K'), ctrl('U'), 'echo done', ENTER,
  ],
  'edit: a long line': [`echo ${'0123456789'.repeat(9)}`, HOME, 'e', DELETE, END, 'x', LEFT.repeat(20), 'y', ctrl('L'), ENTER],
  'edit: other alphabets': ['echo Grüße 日本語 🙂', LEFT.repeat(2), BACKSPACE, 'x', END, ENTER, 'echo ä', BACKSPACE, 'é', ENTER],
  'edit: Ctrl-C and Ctrl-D': ['echo nothing', ctrl('C'), 'echo $?', ENTER, 'cat', ENTER, 'line', ENTER, ctrl('D'), 'sh', ENTER, ctrl('D'), 'echo out', ENTER],
  'history: up and down': [
    'echo 1', ENTER, 'echo 2', ENTER, 'echo 2', ENTER, UP, UP, UP, DOWN, ENTER, ctrl('P'), ctrl('N'), 'false', ENTER, 'history', ENTER,
  ],
  'complete: a command': ['mkdi', TAB, ctrl('U'), 'sha5', TAB, ctrl('U'), 'nosuchthing', TAB, ctrl('U'), 'md5', TAB, ' one.txt', ENTER],
  'complete: files': [
    'ls o', TAB, ctrl('U'), 'ls tw', TAB, TAB, 'o', TAB, ENTER, 'cat fol', TAB, TAB, 'h', TAB, ENTER, 'ls a', TAB, TAB, ENTER, 'ls "a', TAB, ENTER, ctrl('C'),
    'cat < o', TAB, ENTER, 'echo hi > new; cat ne', TAB, ENTER, './f', TAB, ctrl('U'), 'cd ~/f', TAB, ENTER, 'ls /etc/pass', TAB, ctrl('U'),
  ],
  'complete: users and variables': ['echo ~roo', TAB, ENTER, 'echo $HO', TAB, ENTER],
  'jobs: stop, fg, bg': [
    'sleep 1000', ENTER, ctrl('Z'), 'jobs', ENTER, 'sleep 2000 &', ENTER, 'jobs', ENTER, 'fg %1', ENTER, ctrl('C'), 'echo $?', ENTER,
    'jobs', ENTER, 'kill %2', ENTER, 'wait', ENTER, 'jobs', ENTER,
  ],
  'jobs: cat stops when it reads': [
    'sleep 0.5 && cat &', ENTER, 'sleep 1', ENTER, 'jobs', ENTER, 'fg', ENTER, 'text', ENTER, ctrl('Z'), 'kill %1', ENTER, 'sleep 1', ENTER, 'jobs', ENTER,
  ],
  'jobs: a pipeline': ['sleep 1000 | cat', ENTER, ctrl('Z'), 'jobs', ENTER, 'fg', ENTER, ctrl('C'), 'echo $?', ENTER],
  'jobs: exit with a stopped job': ['sleep 1000', ENTER, ctrl('Z'), 'exit', ENTER],
  'interrupt: loops': [
    'while :; do :; done', ENTER, ctrl('C'), 'echo $?', ENTER, 'while :; do sleep 1000; done', ENTER, ctrl('C'), 'echo $?', ENTER,
    'for i in 1 2 3; do cat; echo $i; done', ENTER, ctrl('C'), 'echo $?', ENTER,
  ],
  'interrupt: a trap': ['trap "echo caught" INT', ENTER, 'sleep 1000', ENTER, ctrl('C'), 'x', ctrl('C'), 'trap - INT', ENTER],
  'interrupt: wait and read': ['read x', ENTER, 'abc', ctrl('C'), 'echo $? $x', ENTER, 'sleep 1000 &', ENTER, 'wait', ENTER, ctrl('C'), 'echo $?', ENTER, 'kill $!', ENTER, 'jobs', ENTER],
  'several lines': [
    'if true', ENTER, 'then echo yes', ENTER, 'fi', ENTER, 'cat << END', ENTER, 'one $HOME', ENTER, 'END', ENTER, 'echo "a', ENTER, 'b"', ENTER,
    'echo a \\', ENTER, 'b', ENTER, UP, ctrl('C'), 'for i in 1 2', ENTER, ctrl('C'), 'echo $?', ENTER, ')', ENTER, 'echo $?', ENTER,
  ],
  'read': ['read -p "Name: " name', ENTER, 'Ann', BACKSPACE, 'x', ENTER, 'echo $name', ENTER, 'read -s x', ENTER, 'secret', ENTER, 'echo $x', ENTER, 'read -n 1 y', ENTER, 'z', 'echo $y', ENTER],
  'the settings of the terminal': ['stty -a | sed "s/ line = 0;//"', ENTER, 'stty size', ENTER, 'stty -echo', ENTER, 'echo unseen', ENTER, 'stty echo', ENTER, 'echo seen', ENTER, 'tty', ENTER],
  'vi': ['vi one.txt', ENTER, 'ifirst line', ENTER, 'second', '\x1b', 'k', '0', 'x', ':wq', ENTER, 'cat one.txt', ENTER],
};

type Step = [typed: string, screen: string[], line: string];

const options = process.argv.slice(2);
const only = options.filter((option) => !option.startsWith('--'));
const names = Object.keys(SESSIONS).filter((name) => !only.length || only.some((text) => name.includes(text)));
const expectedPath = new URL('./expected/sessions.json', import.meta.url);
const expected: Record<string, Step[]> = existsSync(expectedPath) ? JSON.parse(readFileSync(expectedPath, 'utf8')) : {};
limitThisScript({ megabytes: 3000, seconds: 3600 });

/** How long Alpine may need to answer, and how long nothing changes after that, in milliseconds. */
const ANSWER = 5000;
const QUIET = 1500;
/** After each Enter here. */
const PAUSE = 300;

/** Types everything in Alpine. */
async function record(name: string, index: number): Promise<Step[]> {
  await using screen = await Screen.inDocker(ALPINE, `cauldron-cli-terminal-${process.pid}-${index}`, ['/bin/sh', '-c', SETUP]);
  await screen.until(({ line }) => line.endsWith('# '), 'the first prompt', 60);
  await sleep(QUIET);
  const steps: Step[] = [['', screen.lines, screen.line]];
  for (const typed of SESSIONS[name]) {
    const before = screen.output;
    screen.type(typed);
    const end = performance.now() + ANSWER;
    while (screen.output === before && performance.now() < end) await sleep(50);
    for (let seen; seen !== screen.output; await sleep(QUIET)) seen = screen.output;
    steps.push([typed, screen.lines, screen.line]);
  }
  return steps;
}

/** Records a session until it was the same twice, because the PC can be so busy that a step takes too long. */
async function recordSafely(name: string, index: number): Promise<Step[] | undefined> {
  const seen: string[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const steps = await record(name, 100 * attempt + index);
    if (seen.includes(JSON.stringify(steps))) return steps;
    seen.push(JSON.stringify(steps));
  }
  return undefined;
}

/** Types everything here. Returns what is different, if there is something. */
async function compare(name: string, files: ReturnType<typeof image>): Promise<string | undefined> {
  await using screen = await Screen.start(files, ['/bin/sh', '-c', SETUP], ['PATH=/usr/bin:/bin']);
  let last = '';
  for (const [typed, lines, line] of expected[name]) {
    // Enter shows at once, but then the program has to start. Keys that come before that look different, also on Linux.
    if (last === ENTER) await sleep(PAUSE);
    if (typed) screen.type(typed);
    last = typed;
    const isSame = () => screen.line === line && screen.lines.join('\n') === lines.join('\n');
    try {
      await screen.until(isSame, 'the same screen', 10);
    } catch {
      return `after ${JSON.stringify(typed)}\n--- Linux\n${lines.join('\n')}|\n--- here\n${screen.lines.join('\n')}|\n${screen.log.join('\n')}`;
    }
  }
  return undefined;
}

/** Three sessions at the same time, because most of it is waiting. */
async function forEach(work: (name: string, index: number) => Promise<void>): Promise<void> {
  const queue = [...names.entries()];
  const next = async () => {
    for (let session; (session = queue.shift()); ) await work(session[1], session[0]);
  };
  await Promise.all([next(), next(), next()]);
}

if (options.includes('--record')) {
  await forEach(async (name, index) => {
    const steps = await recordSafely(name, index);
    if (steps) expected[name] = steps;
    else {
      delete expected[name];
      console.log(`never the same on Linux: ${name}`);
    }
  });
  const sorted = Object.keys(SESSIONS).filter((name) => expected[name]);
  const text = sorted.map((name) => `${JSON.stringify(name)}: [\n${expected[name].map((step) => `  ${JSON.stringify(step)}`).join(',\n')}\n]`);
  writeFileSync(expectedPath, `{\n${text.join(',\n')}\n}\n`);
  console.log(`recorded ${sorted.length} of ${Object.keys(SESSIONS).length} sessions`);
  process.exit(0);
}

const files = image();
let different = 0;
let steps = 0;
await forEach(async (name) => {
  steps += expected[name].length;
  const difference = await compare(name, files);
  if (!difference) return;
  different++;
  console.log(`DIFFERENT  ${name}, ${difference}`);
});
console.log(`${names.length - different} of ${names.length} sessions with ${steps} steps look the same as on Linux.`);
process.exit(different ? 1 : 0);
