# Submodules, sparse checkouts, attributes, line endings, unusual names, large numbers of files.
git init -q lib
(cd lib && commit lib lib && commit lib-2 lib)
git init -q project
cd project
commit base file
r git -c protocol.file.allow=always submodule add ../lib vendor/lib
r git status
tick
r git commit -m 'Add a submodule'
r git submodule status
r cat .gitmodules
(cd vendor/lib && commit inside lib)
r git status -s
r git diff --submodule=log
r git submodule update
r git submodule foreach 'echo $name; git rev-parse --short HEAD'
r git submodule summary
cd ..
r git -c protocol.file.allow=always clone --recurse-submodules project copy
r git -C copy submodule status
r git -C copy submodule deinit --all
r git -c protocol.file.allow=always -C copy submodule update --init
r git -C copy/vendor/lib log --oneline
cd project
r git submodule absorbgitdirs
r git submodule set-url vendor/lib ../other
r git diff
r git checkout -q .gitmodules
r git rm -q vendor/lib
r git status -s
r git reset -q --hard
mkdir -p a/b c/d
for path in a/1 a/b/2 c/3 c/d/4; do echo "$path" > "$path"; done
git add .
tick
git commit -qm tree
r git sparse-checkout set a
r find . -path ./.git -prune -o -type f -print | sort
r git sparse-checkout list
r git status
r git ls-files -t
r git sparse-checkout add c/d
r ls c
r git sparse-checkout disable
r ls c
printf 'one\r\ntwo\r\n' > crlf
printf 'one\ntwo\n' > lf
r git -c core.autocrlf=true add crlf lf
r git ls-files --eol crlf lf
printf '*.sh text eol=lf\n*.bat text eol=crlf\n*.id ident\n*.bin binary\n' > .gitattributes
printf 'echo\n' > a.bat
printf 'echo\r\n' > a.sh
printf '$Id$\n' > a.id
printf 'x\n' > a.bin
r git add .
r git commit -qm attributes
rm a.bat a.sh a.id
r git checkout .
r od -c a.bat
r od -c a.sh
r cat a.id
r git check-attr -a a.bin a.sh
printf 'umlaut\n' > 'über.txt'
printf 'space\n' > 'with space'
printf 'newline\n' > 'new
line'
printf 'quote\n' > 'q"uote'
mkdir 日本
printf 'x\n' > 日本/語
r git status -s
r git status -sz
echo
r git -c core.quotePath=false status -s -uall
r git add .
r git diff --cached --stat
r git diff --cached 'über.txt' 日本
r git commit -qm names
r git ls-files
r git ls-files -z
echo
chmod +x lf
r git diff
r git update-index --chmod=+x lf
r git status -s
r git commit -qm mode
rm link 2> /dev/null
ln -s lf link
git add link
git commit -qm link
rm link
echo file > link
r git status -s
r git diff
r git checkout link
r ls -l link | cut -c1-10
mkdir many
cd many
i=0
while [ $i -lt 1500 ]; do echo $i > f$i; i=$((i + 1)); done
cd ..
r git status -s
git status -s -uall | wc -l
git add many
git status -s | wc -l
tick
git commit -qm many
r git status
rm many/f7
echo x > many/f8
touch many/f9
r git status -s
r git config core.untrackedCache true
r git status -s
touch many/new
r git status -s
r git config index.version 4
r git update-index --force-write-index
r git status -s
r git config core.splitIndex true
r git status -s
r git checkout -q -f .
r git config feature.manyFiles true
r git status
r git clean -fdq
