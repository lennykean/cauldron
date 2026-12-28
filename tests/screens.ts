// What a person sees who works in a terminal: runs shells, editors and other interactive programs,
// types into them, and compares the whole screen after each step with real Docker.
//   node tests/screens.ts [NAME...]     these, or all whose names contain one of the texts, on our machine
//   --record       runs them in real Docker, and stores the screens in screens/expected
//   --show         prints all screens, and not only what is different
//   --play         only plays them, and prints the screens
//   --on=chromium  our machine in a page of Chromium. `disk` is in Node, with files on a disk. Usually they are in
//                  memory. With --play, it can also be `docker`
//   --limit=20     how many seconds a screen can take
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { finish } from '../tools/finish.ts';
import type { Kind } from './src/machines.ts';
import { leaveRoomForOthers, withSlot } from './src/slots.ts';
import { docker, ourMachine } from './screens/places.ts';
import { compare, format, formatOne, nameOf, parse, record, type Session, type Step, stepsOf } from './screens/session.ts';
import { sessions } from './screens/sessions.ts';

const { values: options, positionals: wanted } = parseArgs({
  allowPositionals: true,
  options: {
    record: { type: 'boolean' },
    show: { type: 'boolean' },
    play: { type: 'boolean' },
    on: { type: 'string', default: 'node' },
    limit: { type: 'string', default: '30' },
  },
});

const fileOf = (name: string): URL => new URL(`./screens/expected/${name}.txt`, import.meta.url);

/** Both next to each other would be too wide for most windows. So only lines that differ. */
function difference(expected: string, found: string, names = ['Docker', 'here']): string {
  const [one, other] = [expected, found].map((text) => text.split('\n'));
  const [first, second] = names.map((name) => `  ${name.padEnd(8)}`);
  const lines: string[] = [];
  for (let index = 0; index < Math.max(one.length, other.length); index++) {
    if (one[index] === other[index]) continue;
    lines.push(first + (one[index] ?? ''), second + (other[index] ?? ''));
  }
  return lines.join('\n');
}

/**
 * Records it until two runs in a row show the same. A busy PC can stop in the middle of a screen,
 * so each run waits longer than the one before.
 */
async function recordSafely(session: Session): Promise<string> {
  let before: string[] | undefined;
  for (const quiet of [500, 1000, 2000, 4000]) {
    const screens = await record(docker, session, quiet);
    const first = screens.findIndex((screen, index) => before && screen !== before[index]);
    if (before && first < 0) return format(session, screens);
    if (before) {
      console.log(`  not the same as before, after ${nameOf(stepsOf(session)[first])}:`);
      console.log(difference(before[first], screens[first], ['before', 'now']));
    }
    before = screens;
  }
  throw new Error('It looks different each time');
}

const log: string[] = [];
const machine = options.on === 'docker' ? docker : ourMachine(options.on as Kind, (text) => void log.push(text));
let failed = 0;

const isWanted = (name: string): boolean => wanted.some((text) => (text in sessions ? name === text : name.includes(text)));
const chosen = Object.entries(sessions).filter(([name]) => !wanted.length || isWanted(name));
if (chosen.length > 3) leaveRoomForOthers();
for (const [name, session] of chosen) {
  const file = fileOf(name);
  try {
    if (options.record) {
      const text = await withSlot('container', () => recordSafely(session));
      writeFileSync(file, text);
      console.log(`recorded  ${name}`);
      if (options.show) console.log(text);
      continue;
    }
    if (options.play) {
      let before = performance.now();
      const show = (step: Step, screen: string): void => {
        const now = performance.now();
        console.log(`${formatOne(step, screen)}(${((now - before) / 1000).toFixed(1)} s)`);
        before = now;
      };
      await withSlot(options.on === 'docker' ? 'container' : 'machine', () => record(machine, session, 1500, show));
      continue;
    }
    if (!existsSync(file)) {
      console.log(`missing   ${name}: record it first`);
      continue;
    }
    const start = performance.now();
    const expected = parse(readFileSync(file, 'utf8'));
    const differences = await withSlot('machine', () => compare(machine, session, expected, Number(options.limit) * 1000));
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    console.log(`${differences.length ? 'differs ' : 'same    '}  ${name}  (${expected.length} screens, ${seconds} s)`);
    if (differences.length) failed++;
    for (const { step, expected, found } of differences) {
      console.log(`  after ${step}:`);
      console.log(options.show ? `--- Docker\n${expected}\n--- here\n${found}\n---` : difference(expected, found));
    }
  } catch (error) {
    failed++;
    console.log(`broken    ${name}: ${(error as Error).stack}`);
    if (!options.record) await machine.close().catch(() => {});
  }
  if (log.length) console.log(log.splice(0).slice(-30).map((line) => `  log  ${line}`).join('\n'));
}
await machine.close().catch(() => {});
await finish(failed ? 1 : 0);
