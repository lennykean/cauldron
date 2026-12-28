git init -q project
cd project
r git hash-object -w --stdin < /dev/null
echo hello > hello
r git hash-object hello
r git update-index --add hello
r git write-tree
tree=$(git write-tree)
r git commit-tree -m plumbing "$tree"
commit=$(git commit-tree -m plumbing "$tree")
r git update-ref HEAD "$commit"
r git status -s
printf 'blob %s\n' x | r git cat-file --batch-check
printf '%s\n' HEAD HEAD: missing HEAD:hello | r git cat-file --batch-check='%(objectname) %(objecttype) %(objectsize) %(rest)'
printf '%s\n' HEAD:hello HEAD | r git cat-file --batch
printf 'contents HEAD:hello\ninfo HEAD\nflush\n' | r git cat-file --batch-command
for n in $(seq 60); do commit "Commit $n" "f$((n % 7))" ; done
r git count-objects -v
r git log --oneline -3
r git rev-list --count HEAD
r git repack -adfq
r git count-objects -v
r git verify-pack -v .git/objects/pack/*.idx
r git fsck --full
r git gc --quiet
r git prune
r git fsck
r git commit-graph write --reachable
r git commit-graph verify
r git multi-pack-index write
r git multi-pack-index verify
r git log -S'Commit 30' --oneline
r git log -G'Commit 3[0-3]$' --oneline
r git log --grep='Commit 5' --format=%s
r git log --since=2005-04-07T22:30:00 --until=2005-04-07T22:40:00 --format='%cI %s'
r git log --author=Nobody
r git log --stat -2
r git log --name-status -2 --format=
r git log --raw -2 --abbrev=40
r git log -L1,2:f3 -1
r git log --format='%H|%T|%P|%an|%ae|%ad|%at|%D|%B' --date=iso -2
r git log --date=format:'%Y week %V' --format=%ad -1
r git log --date=relative --format=%s -1
r git rev-list --objects HEAD~2..HEAD
r git diff-tree -r --name-status HEAD~3 HEAD
r git diff-tree --root --stat HEAD
r git diff --dirstat HEAD~3
r git diff --name-only HEAD~10
r git blame -L1,3 f1
r git blame --porcelain -L1,1 f1
r git grep -n 'Commit 1[0-2]'
r git grep -c Commit
r git grep -l --cached 'Commit 7' HEAD~50 -- f0
r git grep -h -P 'Commit (?=4\d)' f1
r git ls-files -s -m -d -o
r git ls-files --eol
r git read-tree -m HEAD~5 HEAD
r git checkout-index -a -f
r git update-index --refresh
r git update-index --cacheinfo 100755,ce013625030ba8dba906f756967f9e9ca394464a,run
r git diff-index --cached HEAD
r git diff-files
r git ls-tree HEAD
r git ls-tree -l --name-only HEAD f1 hello
r git merge-tree HEAD~5 HEAD~1
r git merge-file -p f1 f2 f3
r git var GIT_AUTHOR_IDENT
r git check-ref-format --branch @{-1}
r git check-ref-format refs/heads/..bad
printf '# comment\n\n\ntext   \n\n' | r git stripspace -s
r git column --mode=column --width=60 < /dev/null
r git patch-id < /dev/null
r git show | git patch-id --stable
r git interpret-trailers --trailer 'Signed-off-by: Me <me@example.com>' /dev/null
r git hash-object -t tree /dev/null
r git replace HEAD~1 HEAD~2
r git log --oneline -3
r git replace -d "$(git rev-parse HEAD~1)"
r git notes add -m 'A note' HEAD
r git log -1 --format='%s%n%N'
r git notes show
r git rev-parse --verify 'HEAD^{commit}' --quiet
r git rev-parse HEAD^2
r git rev-parse --git-path hooks
r git rev-parse --show-object-format
r git show-index < "$(ls .git/objects/pack/*.idx | head -1)"
r git unpack-file HEAD:hello
r git for-each-repo --config=x status
r git fast-export --all
