# What people do with Git every day, with output that does not change.
git init project
cd project || exit
echo "one" >file
mkdir folder && seq 1 100 >folder/numbers
printf '*.log\n' >.gitignore
touch debug.log
git add .
git status --short
git commit -m "First commit"
echo "two" >>file
git diff
git commit -am "Second commit" --quiet
git log --oneline --stat
git switch -c feature
sed -i 's/^50$/fifty/' folder/numbers
git commit -qam "Change a number"
git switch -q main
echo "three" >>file && git commit -qam "Third commit"
git merge feature -m "Merge the feature"
git log --graph --oneline --all
git switch -qc conflict HEAD~2
echo "other" >>file && git commit -qam "Conflict"
git merge main
git status --short
git checkout --ours file && git add file && git commit -qm "Solved"
git show --stat --format='%h %an %ad %s' --date=iso HEAD | head -n 3
git tag -a v1 -m "Version 1"
git describe --always
echo "changed" >>file && git stash && git stash pop --quiet && git restore file
git grep -n fifty
git blame -s folder/numbers | sed -n '49,51p'
git ls-files -s
git rev-parse HEAD
