// Runs shell scripts with our git in a container of the kernel, in Node.
//
//   node cli/tools/git/test/container.ts 'git init a && cd a && git status'
//
// The container has the files of Cauldron's terminal, our programs in /opt/cauldron, and a home
// folder of its own. With GIT_TOOLS=FOLDER, the programs come from there, to try out changes.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type Files, image, run, type Result } from '../../../terminal/test/container.ts';
import { limitThisScript } from '../../../../tools/limit.ts';

const here = import.meta.dirname;

export const PREFIX = '/opt/cauldron';

/** The same for all runs, so that the names of commits are always the same too. */
export const ENV = [
  `PATH=${PREFIX}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  'HOME=/home/dev', 'TZ=UTC', 'LANG=C.UTF-8', 'GIT_CONFIG_NOSYSTEM=1',
  'GIT_AUTHOR_NAME=A U Thor', 'GIT_AUTHOR_EMAIL=author@example.com', 'GIT_AUTHOR_DATE=1112911993 -0700',
  'GIT_COMMITTER_NAME=C O Mitter', 'GIT_COMMITTER_EMAIL=committer@example.com', 'GIT_COMMITTER_DATE=1112911993 -0700',
];

/** Where our programs are on this PC. If something has changed, this builds them first. */
export const programsFolder = (): string =>
  process.env.GIT_TOOLS ?? execFileSync('sh', [resolve(here, '../programs.sh')], { encoding: 'utf8' }).trim();

/** Everything in a folder of this PC, as files of a container under `target`. */
export function readFolder(folder: string, target: string): Files {
  const files: Files = {};
  for (const name of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
    const path = join(folder, name);
    const info = lstatSync(path);
    files[`${target}/${name}`] = info.isSymbolicLink()
      ? { link: readlinkSync(path) }
      : { ...(info.isFile() && { content: readFileSync(path) }), mode: info.mode & 0o777 };
  }
  return files;
}

/** Our programs, as files of a container. */
export const toolFiles = (): Files => readFolder(programsFolder(), PREFIX);

/** Runs a script with /bin/sh, in an empty folder that belongs to the user. */
export function runScript(script: string, { files = {}, env = ENV, seconds = 60 }: { files?: Files; env?: string[]; seconds?: number } = {}): Promise<Result> {
  return run(
    {
      ...image(),
      '/home/dev': {}, '/work': {},
      ...toolFiles(),
      ...files,
      '/script': { content: Buffer.from(`cd /work\n${script}`), mode: 0o755 },
    },
    // Without a terminal, so that git does not wait for a password.
    ['/bin/sh', '-c', 'setsid /bin/sh /script; exit $?'],
    env,
    seconds,
  );
}

if (import.meta.main) {
  limitThisScript({ megabytes: 1500, seconds: 300 });
  const script = process.argv.slice(2).join('\n') || readFileSync(0, 'utf8');
  const { code, output, log } = await runScript(script, { seconds: 240 });
  process.stdout.write(Buffer.from(output, 'latin1'));
  for (const line of log) console.error(`[kernel] ${line}`);
  process.exitCode = code;
}
