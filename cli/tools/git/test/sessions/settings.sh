git init -q project
cd project
r git config user.name
r git config --global user.name 'Some Body'
r git config user.email me@example.com
r git config --list --show-scope --show-origin
r git config get user.name
r git config set core.editor 'vi -n'
r git config --get-regexp '^user'
r git config --type=bool --get core.bare
r git config --type=int x.size 10k
r git config --type=int --get x.size
r git config --type=bool x.no maybe
r git config --add x.multi a
r git config --add x.multi b
r git config --get-all x.multi
r git config x.multi c
r git config --unset-all x.multi
r git config --rename-section x y
r cat .git/config
printf '[user]\n\tname = Included\n' > ../included
r git config include.path ../../included
r git config user.name
r git config "includeIf.gitdir:/work/.path" ../../included
r git config --remove-section core
printf '[broken\n' >> .git/config
r git status
sed -i '$d' .git/config
r git -c user.name=Other config user.name
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=a.b GIT_CONFIG_VALUE_0=c r git config a.b
r git var -l | sed 's|^GIT_SHELL_PATH=.*/sh$|GIT_SHELL_PATH=OURS|'
r git config --global --list
r git config -f /no/such/file --list
r git config list --local --name-only
r git config --system --list
unset GIT_CONFIG_NOSYSTEM
printf '[system]\n\tvalue = yes\n' > /etc/gitconfig
r git config --system --list --show-origin
r git config system.value
printf 'global.ignored\n' > "$HOME/ignore"
r git config --global core.excludesFile '~/ignore'
touch global.ignored
r git status -s
r git check-ignore -v global.ignored other
printf 'one.ignored\n' > .git/info/exclude
printf 'global.ignored\0one.ignored\0other\0' | r git check-ignore --stdin -z -v -n
echo
mkdir -p "$HOME/.config/git"
rm "$HOME/.gitconfig"
printf '[a]\n\tb = xdg\n' > "$HOME/.config/git/config"
r git config --show-origin a.b
r git init --initial-branch=trunk ../named
r git -C ../named symbolic-ref HEAD
r git init --object-format=sha256 ../sha256
cd ../sha256
echo x > x
git add x
r git ls-files -s
r git commit -qm sha256
r git log
r git rev-parse HEAD
r git fsck
cd ..
r git init --ref-format=reftable tables
cd tables
commit one one
commit two two
r git branch other
r git for-each-ref
r git reflog
r git log --oneline
r git refs verify
cd ..
mkdir -p /srv/template/hooks
echo template > /srv/template/description
r git init --template=/srv/template from-template
r cat from-template/.git/description
# Alpine has git-shell, and other packages can add more.
r git help -a | sed -e '/^External commands/,$d' -e '/^$/d'
r git status -h
r git -C /tmp status
r git -C /no/such/folder status
r git commit
mkdir other && chown 1000 other && git init -q other/x && chown -R 1000 other
r git -C other/x status
GIT_CEILING_DIRECTORIES=/work r git -C /work/project/.. rev-parse --git-dir
GIT_DIR=/work/project/.git r git log --oneline
GIT_DIR=/work/project/.git GIT_WORK_TREE=/work/project r git rev-parse --show-toplevel
GIT_TRACE=/work/trace git -C project status > /dev/null
r sed 's/^[0-9:.]* [^ ]* *//' /work/trace
