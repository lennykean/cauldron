// What Git says about work that is in no other place.

import { plural } from './format.ts';

/** `2\nmain\n1\n1\n0\n` in a few words. */
export function wordsFor(output: string): string {
  const [files, branch, commits, remotes, stashesLine = '0'] = output.trim().split('\n').map((line) => line.trim());
  const [changed, ahead, stashes] = [Number(files), Number(commits), Number(stashesLine)];
  if (!branch || Number.isNaN(changed) || Number.isNaN(ahead) || Number.isNaN(stashes)) throw new Error('Git has not answered');
  const words = [
    ...(ahead > 0 ? [plural(ahead, 'unpushed commit')] : []),
    ...(stashes > 0 ? [plural(stashes, 'stash', 'stashes')] : []),
    ...(changed > 0 ? [plural(changed, 'uncommitted file')] : []),
  ];
  if (words.length > 0) return words.join(', ');
  return Number(remotes) > 0 ? 'all pushed' : 'no remote';
}
