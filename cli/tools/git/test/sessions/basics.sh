r git --version
r git init project
cd project
r git status
r git log
printf 'one\ntwo\nthree\n' > numbers
mkdir -p src/deep
echo 'int main(void) { return 0; }' > src/main.c
echo deep > src/deep/file
printf 'a\0b' > binary
ln -s numbers link
r git status
r git status --short -uall
r git status --porcelain=v2 -z --branch -uall
echo
r git add .
r git status --short
tick
r git commit -m 'First commit

With a body.'
r git show --stat --format=fuller
r git ls-files --stage
r git ls-tree -r HEAD
r git cat-file -p HEAD
r git cat-file -t HEAD^{tree}
echo four >> numbers
echo changed > src/deep/file
r git diff
r git diff --stat
r git diff --numstat
r git diff --word-diff
r git add numbers
r git diff --cached
r git status
r git restore --staged numbers
r git status -s
r git commit -am 'Second commit'
r git log --oneline
r git log -p
r git rm -q binary
r git mv numbers digits
r git status
tick
r git commit -m 'Move and remove'
r git log --follow --format='%h %an %s' digits
r git show HEAD~1:numbers
r git checkout HEAD~1 -- numbers
r git status -sb
r git reset --hard HEAD~1
r git reflog
r git clean -fdx
echo ignored > build.log
echo '*.log' > .gitignore
r git status --ignored -s
r git check-ignore -v build.log
r git clean -nX
r git add -N .gitignore
r git diff
r git stash
r git stash list
r git stash show -p
r git stash pop
r git add .gitignore
r git commit -qm 'Ignore logs'
r git blame src/main.c
r git shortlog -s HEAD
r git describe --always
r git rev-parse HEAD HEAD~1 main --abbrev-ref HEAD
r git rev-parse --show-toplevel --git-dir --is-inside-work-tree
r git rev-parse nothing
r git nothing
