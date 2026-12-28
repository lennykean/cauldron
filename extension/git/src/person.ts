// Git writes into each commit who made it, and a new container does not know that. So the editor asks before Git
// needs it. Afterwards would be too late: without a name, a rebase stops in the middle.

export interface Person {
  name: string;
  email: string;
}

/** Runs `git` where the command runs that is asked about, and returns its output. */
export type Ask = (...args: string[]) => Promise<string>;

/** What makes commits, and tags with a text. */
const NAMED = ['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'tag', 'pull'];
/** With these, the same commands make none. */
const WITHOUT = ['--abort', '--quit', '--skip', '--ff-only', '-d'];

/** Whether this command needs a name, and Git does not know any. */
export async function lacksPerson(args: readonly string[], git: Ask): Promise<boolean> {
  const command = args.find((arg, at) => !arg.startsWith('-') && args[at - 1] !== '-c');
  if (!command || !NAMED.includes(command) || args.some((arg) => WITHOUT.includes(arg))) return false;
  if (command === 'tag' && !args.includes('-m')) return false;
  if (await git('-c', 'user.useConfigOnly=true', 'var', 'GIT_COMMITTER_IDENT').catch(() => '')) return false;
  // Whoever has no commits of their own only gets those of the others.
  return command !== 'pull' || (await git('rev-list', '--count', '@{upstream}..HEAD').catch(() => '')) !== '0';
}
