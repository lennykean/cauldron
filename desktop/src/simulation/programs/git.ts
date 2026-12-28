// `git clone`, from servers that do not exist. What it prints, and how it fails, is the real thing.

import type { Main, Process } from '../process.ts';

export interface Repository {
  /** The first one is what others get without a wish. */
  branches: string[];
  files: Record<string, string>;
  /** Nobody can see it without this password. */
  password?: string;
}

/** By their names in an address: `github.com/acme/shop`. */
export type Repositories = Record<string, Repository>;

/** An address starts with a protocol, or is written as for `scp`. */
const ADDRESS = /^(?:(?<protocol>[a-z]+):\/\/)?(?:[^@/]+@)?(?<host>[^/:]+)(?::\d+)?[/:](?<path>.+?)(?:\.git)?\/?$/;

/** Bytes for each millisecond of a good line at home. */
const SPEED = 3000;
const PAUSE = 60;

export const git: Main = async (process) => {
  const args = process.args.slice(1);
  while (args[0] === '-c') args.splice(0, 2);
  const [command, ...rest] = args;
  if (command === '--version') return void (await process.print('git version 2.52.0\n'));
  // What the image does without a command.
  if (command === '--help') return void (await process.print('usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]\n           <command> [<args>]\n'));
  if (command === 'clone') return clone(process, rest);
  await process.complain(`git: the stand-in for the machine can only clone, and not ${command ?? 'nothing'}\n`);
  return 1;
};

async function clone(process: Process, args: string[]): Promise<number> {
  const fail = async (text: string) => {
    await process.complain(`fatal: ${text}\n`);
    return 128;
  };
  const at = args.indexOf('--branch');
  const branch = at < 0 ? undefined : args[at + 1];
  const [url = '', folder = '.'] = args.slice(args.indexOf('--') + 1);
  const { protocol, host = '', path = '' } = ADDRESS.exec(url)?.groups ?? {};
  await process.complain(`Cloning into '${folder}'...\n`);
  await process.sleep(250);
  const { repositories } = process.container.kernel;
  const names = Object.keys(repositories);
  if (!names.some((name) => name.startsWith(`${host}/`))) return fail(`unable to access '${url}/': Could not resolve host: ${host}`);
  const repository = repositories[`${host}/${path}`];
  const password = process.env.GIT_PASSWORD;
  // A server does not say that something exists if it does not show it.
  if (!repository || (repository.password && repository.password !== password)) {
    if (!protocol?.startsWith('http')) {
      await process.complain(`git@${host}: Permission denied (publickey).\r\n`);
      return fail('Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.');
    }
    if (password === undefined) return fail(`could not read Username for '${protocol}://${host}': terminal prompts disabled`);
    await process.complain('remote: Invalid username or token. Password authentication is not supported for Git operations.\n');
    return fail(`Authentication failed for '${url}/'`);
  }
  if (branch !== undefined && !repository.branches.includes(branch)) {
    await process.complain(`warning: Could not find remote branch ${branch} to clone.\n`);
    return fail(`Remote branch ${branch} not found in upstream origin`);
  }
  await receive(process, repository);
  checkOut(process, folder, repository, url, branch ?? repository.branches[0]!);
  return 0;
}

/** The history is much larger than the files. */
async function receive(process: Process, { files }: Repository): Promise<void> {
  const size = Object.values(files).reduce((sum, text) => sum + text.length, 0) * 60;
  const objects = Object.keys(files).length * 23;
  const [compressed, deltas] = [Math.ceil(objects * 0.7), Math.ceil(objects * 0.3)];
  await process.complain(`remote: Enumerating objects: ${objects}, done.        \n`);
  await process.complain(`remote: Counting objects: 100% (${objects}/${objects}), done.        \n`);
  await process.complain(`remote: Compressing objects: 100% (${compressed}/${compressed}), done.        \n`);
  const steps = Math.max(8, Math.ceil(size / SPEED / PAUSE));
  const amount = (bytes: number) => (bytes < 2 ** 20 ? `${(bytes / 1024).toFixed(2)} KiB` : `${(bytes / 2 ** 20).toFixed(2)} MiB`);
  const speed = `${((SPEED * 1000) / 2 ** 20).toFixed(2)} MiB/s`;
  for (let step = 1; step <= steps; step++) {
    await process.sleep(PAUSE);
    const share = step / steps;
    const end = step === steps ? `, ${amount(size)} | ${speed}, done.\n` : `, ${amount(size * share)} | ${speed}\r`;
    await process.complain(`Receiving objects: ${String(Math.floor(share * 100)).padStart(3)}% (${Math.floor(objects * share)}/${objects})${end}`);
  }
  await process.complain(`remote: Total ${objects} (delta ${deltas}), reused ${objects - 3} (delta ${deltas - 2}), pack-reused 0 (from 0)        \n`);
  await process.complain(`Resolving deltas: 100% (${deltas}/${deltas}), done.\n`);
}

function checkOut(process: Process, folder: string, { files, branches }: Repository, url: string, branch: string): void {
  const hash = '8f3c21d07b5a4e6c9f10a2b3c4d5e6f708192a3b';
  const config = `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "${branch}"]\n\tremote = origin\n\tmerge = refs/heads/${branch}\n`;
  const own = {
    '.git/HEAD': `ref: refs/heads/${branch}\n`,
    '.git/config': config,
    [`.git/refs/heads/${branch}`]: `${hash}\n`,
    '.git/refs/remotes/origin/HEAD': `ref: refs/remotes/origin/${branches[0]}\n`,
  };
  for (const [path, text] of Object.entries({ ...own, ...files })) {
    const target = process.path(`${folder}/${path}`);
    process.files.makeFolder(target.slice(0, target.lastIndexOf('/')), { parents: true });
    process.files.write(target, text);
  }
}
