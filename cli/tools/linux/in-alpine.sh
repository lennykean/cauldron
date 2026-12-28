# Builds the programs, in a container with Alpine. The sources come in as a tar archive. A folder
# in the shape of /opt/cauldron goes out as another one.
set -eu
exec 3>&1 >&2
apk add --quiet --no-cache build-base linux-headers ncurses-terminfo-base libedit-dev ncurses-dev openssl-dev zlib-dev
out=/opt/cauldron
mkdir -p /src $out/bin $out/lib $out/share
cd /src
tar -x
for archive in *.tar.gz; do tar -xzf "$archive"; done
unzip -q sqlite-*.zip
jobs=${JOBS:-3}

# The loader and the libraries come along. So the programs run in every image, and share one OpenSSL.
loader=$(basename /lib/ld-musl-*.so.1)
cp "/lib/$loader" $out/lib/
export CFLAGS="-Os -ffunction-sections -fdata-sections"
export LDFLAGS="-s -Wl,--gc-sections -Wl,--dynamic-linker=$out/lib/$loader -Wl,-rpath,$out/lib"

# Many images do not know the terminal. These programs also look in our folder.
cp -r /etc/terminfo $out/share/
gcc $CFLAGS -c terminfo.c

cd /src/openssh-*
./configure --quiet --prefix=$out --sysconfdir=/etc/ssh --with-privsep-path=/var/empty \
  --with-default-path=/usr/local/bin:/usr/bin:/bin --disable-pkcs11 \
  --disable-lastlog --disable-utmp --disable-utmpx --disable-wtmp --disable-wtmpx
set -- ssh scp sftp ssh-keygen ssh-add ssh-agent ssh-keyscan
make -j"$jobs" "$@" > /dev/null
cp "$@" $out/bin/

cd /src/sqlite-*
gcc $CFLAGS $LDFLAGS -o $out/bin/sqlite3 shell.c sqlite3.c ../terminfo.o -DHAVE_EDITLINE \
  -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_HAVE_ZLIB -DSQLITE_ENABLE_EXPLAIN_COMMENTS \
  -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_GEOPOLY \
  -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_PERCENTILE -DSQLITE_ENABLE_OFFSET_SQL_FUNC \
  -DSQLITE_ENABLE_UNKNOWN_SQL_FUNCTION -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_ENABLE_DBPAGE_VTAB \
  -DSQLITE_ENABLE_BYTECODE_VTAB -DSQLITE_ENABLE_STMTVTAB -ledit -lncursesw -lz -lm

cd /src/vim-*/src
LIBS=/src/terminfo.o ./configure --quiet --prefix=$out --with-features=normal --with-tlib=ncursesw \
  --with-compiledby=Cauldron --enable-gui=no --without-x --without-wayland --disable-gpm --disable-sysmouse \
  --disable-nls --disable-acl --disable-netbeans --disable-selinux --disable-canberra --disable-libsodium
make -j"$jobs" VIMRCLOC=/etc VIMRUNTIMEDIR=$out/share/vim vim > /dev/null
cp vim $out/bin/
for name in view vimdiff; do ln -s vim $out/bin/$name; done

# musl's ldd only takes one program.
for name in ssh sqlite3 vim; do ldd $out/bin/$name; done | sed -n 's/.* => \(\/usr[^ ]*\).*/\1/p' | sort -u |
  while read -r library; do cp "$library" $out/lib/; done

from=$(cd /src/vim-*/runtime && pwd)
to=$out/share/vim
mkdir -p $to/syntax $to/indent $to/ftplugin $to/pack/dist/opt
cd "$from"
cp defaults.vim filetype.vim scripts.vim ftplugin.vim ftplugof.vim ftoff.vim indent.vim indoff.vim $to/
cp -r autoload colors import plugin $to/
cp -r syntax/shared $to/syntax/
rm -r $to/colors/tools $to/autoload/*complete.vim $to/autoload/xml
for name in comment editorconfig matchit netrw; do cp -r pack/dist/opt/$name $to/pack/dist/opt/; done
for name in syntax synload syncolor nosyntax manual; do cp syntax/$name.vim $to/syntax/; done

# language NAME...: the files for these languages, and for those that they contain, such as css for html.
language() {
  for name; do
    for folder in syntax indent ftplugin; do
      file=$folder/$name.vim
      [ -f "$file" ] && [ ! -f "$to/$file" ] || continue
      cp "$file" "$to/$file"
      # In a shell of its own, because this changes the variables.
      (language $(sed -n "s#^[^\"]*[ /]$folder/\([a-z0-9_]*\)\.vim.*#\1#p" "$file"))
    done
  done
}
language $(cat /src/languages.txt)
find $to \( -name README.txt -o -name '*.info' -o -name test -o -name testdir \) -prune -exec rm -r {} +

# Everything has to work without the libraries of this container.
apk del --quiet build-base linux-headers libedit-dev ncurses-dev openssl-dev zlib-dev ncurses-terminfo-base
export TERM=xterm-256color
$out/bin/ssh -V
$out/bin/ssh-keygen -q -t ed25519 -N '' -f /tmp/key
$out/bin/sqlite3 :memory: 'select sqlite_version()'
$out/bin/vim --version | head -2
for name in $(cat /src/languages.txt); do
  rm -f /tmp/said
  $out/bin/vim -es -u NONE -c 'set nocompatible' -c 'redir! > /tmp/said' -c 'syntax on' -c "set filetype=$name" -c 'redir END' -c 'qa!' || true
  if ! [ -f /tmp/said ] || grep -E '^E[0-9]+:' /tmp/said; then echo "Vim cannot show $name" && exit 1; fi
done
du -sk $out/* && ls -l $out/bin $out/lib
tar -cC $out . >&3
