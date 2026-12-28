git init -q project
cd project
commit base file
for n in 1 2 3 4; do commit "topic $n" "topic-$n"; done
git branch topic
r git reset --hard HEAD~4
commit upstream upstream
r git rebase main topic
r git log --oneline --graph
export GIT_SEQUENCE_EDITOR="sed -i -e 's/^pick \([0-9a-f]*\) # topic 2/squash \1 # topic 2/' -e 's/^pick \([0-9a-f]*\) # topic 3/reword \1 # topic 3/' -e '/topic 4/d'"
export GIT_EDITOR="sh -c 'echo EDITED >> \"\$1\"; cat \"\$1\"' --"
r git rebase -i main
r git log --format='%h %s%n%b' main..
r git reflog show topic -5
r git reset --hard topic@{1}
export GIT_SEQUENCE_EDITOR="sed -i '1s/^pick/edit/'"
r git rebase -i main
r git status
echo amended >> topic-1
tick
r git commit --amend -aqm 'topic 1 amended'
r git rebase --continue
r git log --oneline
unset GIT_SEQUENCE_EDITOR
export GIT_EDITOR=true
r git switch -c clash main~1
echo clash > upstream
git add upstream
tick
git commit -qm clash
r git rebase main
r git status
echo resolved > upstream
r git add upstream
r git rebase --continue
r git log -p -1
r git switch -c autosquash main
commit one one
commit two two
echo fix >> one
tick
r git commit -a --fixup :/one
r git log --oneline -3
r git rebase -i --autosquash main
r git log --oneline -3 --stat
r git rebase --exec 'echo run in $(basename "$PWD")' main
r git rebase --exec false main
r git rebase --abort
r git rebase --onto main~1 main
r git rebase --quit
r git range-diff main~1..autosquash main..autosquash@{1}
r git merge --squash topic
r git status -s
r git commit -qm squashed
r git format-patch -2 --stdout
git format-patch -q -3 -o /work/patches
r git reset -q --hard HEAD~3
r git am /work/patches/*
r git am --abort
r git apply --check /work/patches/0001*
r git apply --stat /work/patches/*
r git cherry main topic
