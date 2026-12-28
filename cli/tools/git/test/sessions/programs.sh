# Everything that makes git start other programs: aliases, hooks, filters, editors, pagers.
git init -q project
cd project
commit base file
r git config --global alias.st 'status -sb'
r git config --global alias.place '!echo "in $PWD with $1 and $GIT_PREFIX"; exit 3'
mkdir -p sub
r git st
cd sub
r git place argument
cd ..
r git -c alias.fail='!exec /no/such/program' fail
cat > /usr/local/bin/git-hello <<'PROGRAM'
#!/bin/sh
echo "hello from git-hello: $*"
exit 5
PROGRAM
chmod +x /usr/local/bin/git-hello
r git hello world
r git helo
printf 'no interpreter line\necho "still runs, $1"\n' > /usr/local/bin/git-plain
chmod +x /usr/local/bin/git-plain
r git plain argument
printf '#!/no/such/interpreter\n' > /usr/local/bin/git-broken
chmod +x /usr/local/bin/git-broken
r git broken
echo text > /usr/local/bin/git-closed
r git closed
for hook in pre-commit prepare-commit-msg commit-msg post-commit post-checkout post-merge pre-rebase post-rewrite; do
  cat > ".git/hooks/$hook" <<HOOK
#!/bin/sh
echo "$hook: \$*" | sed 's/ .*COMMIT_EDITMSG/ FILE/'
echo "index: \$GIT_INDEX_FILE, editor: \$GIT_EDITOR"
HOOK
  chmod +x ".git/hooks/$hook"
done
echo more >> file
tick
r git commit -am 'With hooks'
r git switch -c topic
r git commit --allow-empty --amend -m 'Amended'
r git rebase main
printf '#!/bin/sh\necho no >&2\nexit 1\n' > .git/hooks/pre-commit
echo more >> file
r git commit -am 'Refused'
r git commit -am 'Without hooks' --no-verify
rm .git/hooks/*
printf '#!/no/such/interpreter\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
r git commit --allow-empty -m 'Broken hook'
rm .git/hooks/pre-commit
printf 'echo hi\n' > .git/hooks/pre-commit
r git commit --allow-empty -m 'A hook without the right to run'
rm .git/hooks/pre-commit
echo '*.up filter=upper' > .gitattributes
r git config filter.upper.clean 'tr a-z A-Z'
r git config filter.upper.smudge 'tr A-Z a-z'
seq 20000 | sed 's/$/ some text that is long enough for a pipe to be full/' > big.up
r git add .
r git cat-file -s :big.up
git show :big.up | head -2
rm big.up
r git checkout big.up
r wc -c big.up
r git config filter.upper.smudge 'head -1'
rm big.up
r git checkout big.up
r cat big.up
r git config filter.upper.clean 'exit 1'
echo x > other.up
# git looks into a file again if it is from the same second as the index.
touch -d @1000000000 other.up
r git add other.up
r git config filter.upper.required true
r git add other.up
cat > /usr/local/bin/process <<'PROGRAM'
#!/bin/sh
exec cat
PROGRAM
echo '*.gone filter=gone' > .gitattributes
r git config filter.gone.clean /no/such/program
echo x > a.gone
r git add a.gone
r git commit -qam rest
export GIT_EDITOR='sh -c "echo from the editor > \"\$1\"" --'
r git commit --allow-empty
r git log -1 --format=%B
GIT_EDITOR=/no/such/editor r git commit --allow-empty
GIT_EDITOR=false r git commit --allow-empty
unset GIT_EDITOR
EDITOR='sh -c "cat \$1; echo x" --' r git config --edit
r git config core.pager 'sed s/^/PAGER:/'
r git -p log --oneline -2
GIT_PAGER='head -1' r git -p log --oneline
r git -c core.pager=/no/such/pager -p log --oneline -1
printf '%% %s\n' x > doc
echo 'doc diff=doc' > .gitattributes
r git config diff.doc.textconv 'sed s/%/percent/'
git add doc
git commit -qm doc
echo '% y' >> doc
r git diff doc
GIT_EXTERNAL_DIFF='echo external' r git diff doc
cat > /usr/local/bin/differ <<'PROGRAM'
#!/bin/sh
echo "differ $(cat "$1" | wc -l) $(cat "$2" | wc -l)"
PROGRAM
chmod +x /usr/local/bin/differ
r git config difftool.d.cmd 'differ "$LOCAL" "$REMOTE"'
r git difftool --no-prompt --tool=d doc
cat > /usr/local/bin/credential <<'PROGRAM'
#!/bin/sh
echo "helper: $1" >&2
[ "$1" = get ] && printf 'username=me\npassword=secret\n'
PROGRAM
chmod +x /usr/local/bin/credential
r git config credential.helper credential
printf 'protocol=https\nhost=example.com\n\n' | r git credential fill
r git config --unset credential.helper
r git config credential.helper store
printf 'protocol=https\nhost=example.com\nusername=a\npassword=b\n\n' | r git credential approve
r cat "$HOME/.git-credentials"
printf 'protocol=https\nhost=example.com\n\n' | r git credential fill
# As in Cauldron's terminal, and as the editor does it in environments.
r git config --unset credential.helper
printf '[credential]\n\thelper = store\n' > /etc/gitconfig
printf 'protocol=https\nhost=example.com\n\n' | GIT_CONFIG_NOSYSTEM=0 r git credential fill
rm /etc/gitconfig
mkdir -p /opt/helper
cat > /opt/helper/credential <<'PROGRAM'
#!/bin/sh
echo "helper: $*" >&2
sed 's/^/helper got: /' >&2
[ "$1" = get ] && printf 'username=editor\npassword=from-the-editor\n'
PROGRAM
chmod +x /opt/helper/credential
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=/opt/helper/credential
printf 'protocol=https\nhost=example.com\n\n' | r git credential fill
printf 'protocol=https\nhost=example.com\nusername=editor\npassword=x\n\n' | r git credential approve
printf 'protocol=https\nhost=example.com\nusername=editor\npassword=x\n\n' | r git credential reject
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
r git config credential.helper ''
export GIT_ASKPASS=/usr/local/bin/ask
printf '#!/bin/sh\necho "asked: $1" >&2\necho answer\n' > /usr/local/bin/ask
chmod +x /usr/local/bin/ask
printf 'protocol=https\nhost=example.com\n\n' | r git credential fill
unset GIT_ASKPASS
printf 'protocol=https\nhost=example.com\n\n' | GIT_TERMINAL_PROMPT=0 r git credential fill
r git config maintenance.auto false
r git maintenance run --task=gc
r git rebase --exec 'exit 4' HEAD~1
r git rebase --abort
