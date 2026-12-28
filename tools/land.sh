#!/bin/sh
# Puts the commits of this worktree on `live`, one worktree at a time.
#   tools/land.sh 'command that has to succeed first'
# If it is a pipe, such as `npm test | tail`, each part has to succeed.
# Rebases on `live`, checks the types of all parts that read a changed file, runs the
# command, and moves `live` forward. On a conflict it stops in the middle of the rebase:
# solve it, `git rebase --continue`, run again.
set -eu
main=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
branch=$(git branch --show-current)
[ -n "$branch" ] && [ "$branch" != live ] || { echo "Run this in a worktree, not on live." >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "Commit your changes first." >&2; git status --short >&2; exit 1; }
lock="$main/.git/land.lock"
git rebase -q live || { echo "Conflict with live. Solve it, continue the rebase, and run this again." >&2; exit 1; }
node tools/types.ts live || { echo "These parts read what you have changed. Nothing was landed." >&2; exit 1; }
[ $# -eq 0 ] || bash -o pipefail -c "$1" || { echo "The check failed. Nothing was landed." >&2; exit 1; }
until mkdir "$lock" 2>/dev/null; do sleep 1; done
trap 'rmdir "$lock"' EXIT
# Somebody may have landed during the check. Then only the rebase is repeated.
git rebase -q live || { echo "Conflict with live. Solve it, continue the rebase, and run this again." >&2; exit 1; }
git -C "$main" merge -q --ff-only "$branch"
echo "Landed: $(git log -1 --format='%h %s')"
