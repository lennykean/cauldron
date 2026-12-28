git init -q project
cd project
commit base base
r git branch topic
r git switch topic
commit topic-1 topic
commit topic-2 topic
r git switch main
commit main-1 main
r git merge topic -m 'Merge topic'
r git log --graph --oneline --all
r git log --first-parent --format='%h %s %p'
r git branch -vv
r git branch --merged
r git branch -d topic
r git switch -c conflict HEAD~1
printf 'ours\n' > base
tick
git commit -qam ours
r git switch main
printf 'theirs\n' > base
tick
git commit -qam theirs
r git merge conflict
r git status
r git diff
r git ls-files -u
r git checkout --ours base
r git merge --abort
r git merge -X theirs conflict -m 'Take theirs'
r cat base
r git log --oneline --graph
r git tag v1
tick
r git tag -a v2 -m 'Version 2'
r git tag -l -n1
r git show v2 --stat
r git describe
r git for-each-ref
r git for-each-ref --format='%(refname:short) %(objecttype) %(upstream)' --sort=-refname
r git switch --detach v1
r git status
r git switch -
r git cherry-pick conflict~0 --strategy-option theirs
r git revert --no-edit HEAD~1
r git cherry-pick --abort
r git reset -q --hard main
r git merge-base main conflict
r git rev-list --count main
r git rev-list --left-right --count main...conflict
r git diff main...conflict
r git show-branch
r git branch -m conflict clash
r git branch -D clash
r git worktree add ../other -b other
r git worktree list
cd ../other
commit in-worktree file
r git status -sb
cd ../project
r git worktree remove ../other
r git worktree list --porcelain
r git log --oneline other -3
r git bisect start main main~3
r git bisect run sh -c 'grep -q theirs base && exit 1 || exit 0'
r git bisect reset
r git name-rev HEAD~2
r git symbolic-ref HEAD
r git update-ref refs/heads/new HEAD~1
r git show-ref
r git pack-refs --all
r git for-each-ref --count=3
r git branch --list 'n*'
r git switch -c main
