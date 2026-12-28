// Commits, branches and rebases of git, which does not ask for safety itself: by default, it calls fsync only for
// packs. People still rely on a commit that git has confirmed.
import { docker, follow, keep } from '../cauldron.ts';
import type { Finding, Work } from '../work.ts';
import { program } from './programs.ts';

/** Brings the repository into order again, as a person would. */
const TIDY = `cd /work && find .git -name '*.lock' -delete
git rebase --abort 2> /dev/null
git reset -q --hard && git clean -qfdx && git checkout -q -f main && git branch --format='%(refname:short)' | grep topic | xargs -r git branch -q -D`;

/** With a folder of Cauldron's own Git, what cli/tools/git/programs.sh prints: that one makes every commit safe. */
export function commits(own?: string): Work {
  const wasSafe = own !== undefined;
  const path = own ? ['-e', 'PATH=/opt/cauldron/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'] : [];
  let confirmed: { hash: string; at: number }[] = [];
  let number = 0;

  return {
    name: 'commits',

    async prepare(cauldron) {
      await keep(cauldron, 'git', ['-v', 'work:/work', ...path, '--entrypoint', 'sleep'], 'alpine/git:v2.52.0', ['1000000']);
      if (own) await docker(cauldron, ['cp', `${own}/.`, 'git:/opt/cauldron/']);
    },

    async work(cauldron, _random, note) {
      // A commit can be there although nobody was told. Its number again would be a commit without changes.
      number += 100;
      const problem = await follow(cauldron, 'git', ['sh', '-c', program('commits.sh'), 'commits.sh', `${number}`], (line) => {
        const [word, count, hash] = line.split(' ');
        if (word !== 'committed') return;
        number = Number(count);
        confirmed.push({ hash: hash!, at: performance.now() });
        note();
      });
      if (/^(fatal|error):/m.test(problem)) throw new Error(problem);
      return problem;
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      const run = (command: string) => docker(cauldron, ['exec', 'git', 'sh', '-c', `cd /work && ${command}`]);
      await docker(cauldron, ['start', 'git']);
      await docker(cauldron, ['exec', 'git', 'git', 'config', '--global', '--add', 'safe.directory', '/work']);
      if (!(await run('ls -d .git/HEAD || true')).trim()) {
        if (confirmed.length) found.push({ kind: 'lost', wasSafe, text: 'The whole repository is gone', age: end - confirmed[0]!.at });
        confirmed = [];
        return found;
      }
      try {
        const locks = (await run("find .git -name '*.lock'")).trim();
        if (locks) found.push({ kind: 'stuck', wasSafe: false, text: `git has left ${locks.split('\n').join(', ')}` });
        // Also what no branch leads to any more, such as commits before a rebase.
        await run('git fsck --full --strict --no-dangling');
        const there = new Set((await run("git cat-file --batch-check='%(objectname)' --batch-all-objects")).split('\n'));
        const missing = confirmed.filter(({ hash }) => !there.has(hash));
        if (missing.length) found.push({ kind: 'lost', wasSafe, text: `${missing.length} commits are gone`, age: end - missing[0]!.at });
        await run(TIDY);
        await run('git log --oneline main');
      } catch (error) {
        found.push({ kind: 'damaged', wasSafe: false, text: `The repository: ${(error as Error).message}` });
        await run('rm -rf .git; rm -rf ./*');
      }
      confirmed = [];
      return found;
    },
  };
}
