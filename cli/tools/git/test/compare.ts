// Runs sessions of git commands in a container of our kernel, and compares every line of their
// output with what the same release of git writes on Linux.
//
//   node cli/tools/git/test/compare.ts               all of them
//   node cli/tools/git/test/compare.ts rebase        only that one
//   node cli/tools/git/test/compare.ts --record      asks Alpine again, in Docker
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { limitThisScript } from '../../../../tools/limit.ts';
import { ENV, runScript } from './container.ts';

const ALPINE = '127.0.0.1:5001/library/alpine:3.25.1';
const SECONDS = 120;
const PARALLEL = 3;

const here = import.meta.dirname;
const options = process.argv.slice(2);
const only = options.filter((option) => !option.startsWith('--'));
limitThisScript({ megabytes: 4000, seconds: 900 });

const prelude = readFileSync(`${here}/sessions/prelude.sh`, 'utf8');
const sessions = readdirSync(`${here}/sessions`)
  .map((file) => basename(file, '.sh'))
  .filter((name) => name !== 'prelude' && (!only.length || only.includes(name)))
  .sort();
const script = (name: string) => `${prelude}\n${readFileSync(`${here}/sessions/${name}.sh`, 'utf8')}`;
const expectedPath = (name: string) => `${here}/expected/${name}.txt`;

/** Where Alpine has git's own programs, and the random names of temporary files. */
const normalize = (text: string) => text
  .replace(/git-blob-\w{6}/g, 'git-blob-RANDOM')
  .replace(/\.merge_file_\w{6}/g, '.merge_file_RANDOM')
  .replaceAll('/usr/libexec/git-core', '/opt/cauldron/libexec/git-core')
  .replaceAll('/usr/share/git-core', '/opt/cauldron/share/git-core');

function runInAlpine(name: string): string {
  const container = `cauldron-git-compare-${process.pid}`;
  const docker = (args: string[], input?: string) => {
    const { status, stdout, stderr } = spawnSync('docker', args, { input, maxBuffer: 1 << 28 });
    if (status !== 0) throw new Error(`docker ${args[0]}: ${stderr}`);
    return stdout.toString('latin1');
  };
  const quote = (text: string) => `'${text}'`;
  docker(['run', '-d', '--rm', '--name', container, ALPINE, 'sleep', '3600']);
  try {
    docker(['exec', container, 'sh', '-c', 'apk add --no-cache git=2.56.1-r0 && mkdir -p /home/dev /work']);
    const run = `cd /work; exec env -i ${ENV.map(quote).join(' ')} timeout -s KILL ${SECONDS} /bin/sh /script`;
    return docker(['exec', '-i', container, 'sh', '-c', `cat > /script; (${run}) > /tmp/output 2>&1 < /dev/null; cat /tmp/output`], script(name));
  } finally {
    spawnSync('docker', ['rm', '-f', container]);
  }
}

if (options.includes('--record')) {
  for (const name of sessions) {
    const [first, second] = [normalize(runInAlpine(name)), normalize(runInAlpine(name))];
    if (first !== second) {
      const lines = first.split('\n');
      const at = lines.findIndex((line, index) => line !== second.split('\n')[index]);
      console.log(`${name}: not always the same on Linux, from line ${at + 1}: ${lines[at]}`);
      process.exitCode = 1;
      continue;
    }
    writeFileSync(expectedPath(name), Buffer.from(first, 'latin1'));
    console.log(`${name}: ${first.split('\n').length - 1} lines`);
  }
  process.exit();
}

let different = 0;
let total = 0;
const queue = [...sessions];

/** Shows what differs, as `diff` does. */
function report(name: string, ours: string): void {
  const { stdout } = spawnSync('diff', ['-a', '-U3', expectedPath(name), '-'], { input: Buffer.from(ours, 'latin1') });
  const lines = stdout.toString().split('\n').slice(2);
  console.log(lines.slice(0, 60).join('\n'));
  if (lines.length > 60) console.log(`... and ${lines.length - 60} more lines`);
}

async function work(): Promise<void> {
  for (let name; (name = queue.shift()); ) {
    if (!existsSync(expectedPath(name))) {
      console.log(`${name}: not recorded yet, see --record`);
      different++;
      continue;
    }
    const expected = readFileSync(expectedPath(name)).toString('latin1');
    const { code, output, log } = await runScript(script(name), { seconds: SECONDS });
    const ours = normalize(output);
    const lines = expected.split('\n').length - 1;
    total += lines;
    for (const line of log) console.log(`  ${name}, kernel: ${line}`);
    if (ours === expected) console.log(`${name}: ${lines} lines, all the same`);
    else {
      different++;
      console.log(`${name}: different (exit code ${code})`);
      report(name, ours);
    }
  }
}
await Promise.all(Array.from({ length: PARALLEL }, work));
console.log(`${total} lines, ${different ? `${different} sessions differ` : 'all the same'}`);
process.exitCode = different ? 1 : 0;
