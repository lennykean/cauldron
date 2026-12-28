// Makes the list of tests anew, from the files in the image. Only needed after a change of
// the Dockerfile or of this file. It keeps what is known about tests that were there before.
//   node tests/ltp/update-list.ts && node tests/ltp/record.ts
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import '../src/ltp.ts';
import { getImage } from '../src/images.ts';
import { mustRun } from '../src/processes.ts';
import { type Expected, readExpected, writeExpected } from './expected.ts';

/** The lists of LTP that we use. Those after the first one get a group of their own. */
const lists = ['syscalls', 'syscalls-ipc', 'ipc', 'pty', 'nptl', 'sched', 'math', 'mm', 'fs'];

/** Tests that we leave out, and why. Others that record.ts leaves out need too many processes. */
const omissions: [RegExp, string][] = [
  [/^sched\/(hackbench0.|sched_stress|starvation|trace_sched01|time-schedule01|pth_str02)$/, 'Only makes load'],
  [/^fs\/(ftest0[134578]|fs_di)$/, 'Writes and reads files for minutes'],
  [/^mm\/thp01$/, 'Runs for minutes'],
  [/^posix\/shm_open\/23-1$/, 'Starts 1000 processes'],
  [/^posix\/semaphores\/sem_philosopher$/, 'Never ends'],
  [
    new RegExp(`^posix/(${[
      'clock_settime/speculative_4-4', 'nanosleep/10000-1', 'pthread_rwlock_rdlock/(2-1|2-2|4-1)', 'pthread_rwlock_unlock/3-1',
      'pthread_rwlock_wrlock/2-1', 'sigaction/9-1', 'sigpause/1-2', 'timer_getoverrun/2-1', 'timer_settime/(1-2|2-1|6-1|9-2)',
    ].join('|')})$`),
    'Takes more than 10 seconds',
  ],
];

/** These write to files for a certain time. A few seconds of that show the same as a minute. */
const shorten = (command: string): string =>
  command.replace(/^(.*\bgrowfiles .* -L) \d+/, '$1 3').replace(/^(.*\brwtest .* -i) \d+s/, '$1 3s');

const { reference } = await getImage('ltp-arm64');
const script = `cd /opt/ltp
  while read -r name folder; do echo "folder $name $folder"; done < folders
  for list in ${lists.join(' ')}; do
    [ -f runtest/$list ] && sed "/^#/d; /^ *$/d; s/^/test $list /" runtest/$list
  done
  for file in posix/*/*; do echo "posix $file"; done`;
const args = ['run', '--rm', '--name', `cauldron-ltp-list-${process.pid}`, '--network', 'none', reference, 'sh', '-c', script];
const lines = (await mustRun('docker', args, { limitSeconds: 120 })).trim().split('\n');

const folders = new Map<string, string>();
const found = new Map<string, Expected>();
const old = existsSync(join(import.meta.dirname, 'expected.txt')) ? readExpected() : new Map<string, Expected>();

function add(name: string, command?: string): void {
  const known = old.get(name);
  const reason = omissions.find(([pattern]) => pattern.test(name))?.[1];
  if (reason) found.set(name, { name, behavior: 'omitted', passed: 0, ms: 0, command, reason });
  else if (known && known.command === command) found.set(name, known);
  else found.set(name, { name, behavior: 'new', passed: 0, ms: 0, command });
}

for (const line of lines) {
  const [kind, ...words] = line.trim().split(/\s+/);
  if (kind === 'folder') {
    folders.set(words[0], words[1]);
  } else if (kind === 'posix') {
    add(words[0]);
  } else if (kind === 'test') {
    const [list, test, ...rest] = words;
    const command = shorten(rest.join(' '));
    const folder = folders.get(rest[0]) ?? '';
    // kernel/syscalls/fork is about fork. The other folders have less useful names.
    const call = /^kernel\/syscalls\/([^/]+)/.exec(folder)?.[1] ?? (list.startsWith('syscalls') ? folder.split('/').at(-1) : list);
    let name = `${call}/${test}`;
    const own = command === test ? undefined : command;
    if (found.has(name)) {
      if (found.get(name)!.command === own) continue;
      name += `_${list}`;
    }
    add(name, own);
  }
}

const gone = [...old.keys()].filter((name) => !found.has(name));
writeExpected(found.values());
console.log(`${found.size} tests, ${[...found.values()].filter(({ behavior }) => behavior === 'new').length} of them new, ${gone.length} gone`);
