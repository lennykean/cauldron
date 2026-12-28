#!/bin/sh
# Creates a worktree with a branch of its own, for work next to others.
#   tools/worktree.sh NAME    ->  .work/trees/NAME, branch live-NAME
set -eu
main=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
tree="$main/.work/trees/$1"
[ -d "$tree" ] || git -C "$main" worktree add -q -b "live-$1" "$tree" live
echo "$tree"
