git init -q --bare origin.git
r git clone origin.git one
cd one
commit 'First commit' a b/c
commit 'Second commit' a
r git push -u origin main
r git status
r git remote -v
r git tag v1
r git push --tags
r git push origin main:other
cd ..
r git clone origin.git two
cd two
r git branch -a
r git log --oneline --decorate
commit 'From two' d
r git push
cd ../one
commit 'From one' e
r git push
r git fetch
r git status
r git log --oneline --graph --all
r git pull --rebase
r git push
r git log --oneline --graph
r git push origin --delete other
r git fetch --prune
r git ls-remote origin
r git push origin HEAD~2:main
r git push --force-with-lease origin HEAD~2:main
r git push origin main
cd ..
r git clone --depth 1 "file://$PWD/origin.git" shallow
r git -C shallow log --oneline
r git -C shallow fetch --unshallow
r git -C shallow rev-list --count HEAD
r git clone --bare origin.git mirror.git
r git clone --filter=blob:none --no-checkout "file://$PWD/origin.git" partial
r git -C partial rev-list --objects --missing=print HEAD
cat > origin.git/hooks/pre-receive <<'HOOK'
#!/bin/sh
echo "hook to stdout"
echo "hook to stderr" >&2
while read old new ref; do echo "$ref"; done
[ ! -e refuse ]
HOOK
cat > origin.git/hooks/post-receive <<'HOOK'
#!/bin/sh
echo "after the push"
HOOK
chmod +x origin.git/hooks/*-receive
cd two
r git pull
commit 'With hooks' d
r git push
touch ../origin.git/refuse
commit 'Refused' d
r git push
r git status -sb
rm ../origin.git/refuse
cat > ../origin.git/hooks/update <<'HOOK'
#!/bin/sh
echo "update $1"
[ "$1" != refs/heads/secret ]
HOOK
chmod +x ../origin.git/hooks/update
r git push origin main main:secret
r git push --porcelain origin main main:secret
r git -c protocol.version=0 fetch origin
r git -c protocol.version=0 clone "file://$PWD/../origin.git" ../v0
r git -c protocol.version=1 ls-remote "file://$PWD/../origin.git"
r git bundle create ../all.bundle --all
r git bundle verify ../all.bundle
r git clone ../all.bundle ../from-bundle
r git -C ../from-bundle log --oneline -2
r git remote add upstream ../one
r git fetch upstream
r git remote show upstream
r git remote rename upstream one
r git remote remove one
r git branch -r
r git request-pull v1 ../origin.git main
r git archive --format=tar HEAD -o ../a.tar
r tar -tf ../a.tar
r git archive --remote=../origin.git --prefix=p/ --format=tar main -o ../b.tar
