// Command lines that must do the same in Alpine and in our container. Each one starts
// with fresh files, see files.mjs.

/** Small archives that BusyBox can read but not write. Each contains "hello wosix". */
const XZ = '/Td6WFoAAATm1rRGBMAQDCEBFgAAAAAAAAAAAHuwVCgBAAtoZWxsbyB3b3NpeAoAAq/j1gSebuAAASwMrpIBEB+2830BAAAAAARZWg==';
const LZMA =
  'XQAAgAD//////////wA0GUnujekXiTpN60yneJwc//542AA=';
const ZIP =
  'UEsDBAoAAAAAAKMgQyr+wwj3DAAAAAwAAAAJAAAAaGVsbG8udHh0aGVsbG8gd29zaXgKUEsBAh4DCgAAAAAAoyBDKv7DCPcMAAAADAAAAAkAAAAAAAAAAQAAAKSBAAAAAGhlbGxvLnR4dFBLBQYAAAAAAQABADcAAAAzAAAAAAA=';

export const COMMANDS = `
# Files and directories
ls
ls -l
ls -la dir
ls -lan dir
ls -1 -r
ls -p
ls -F
ls -R dir
ls -lh noise
ls -ld dir dirlink link
ls -l dirlink/
ls -S -l
ls -1 -t
ls -l --full-time words
ls nothing
ls words nothing dir
ls -l dir | grep txt | wc -l
cat words
cat -n story
cat -A story
cat -v bytes
cat words no-newline empty
cat nothing
cat dir
cat - < words
cat link dangling
tac words
tac no-newline
rev story
head story
head -n 2 words story
head -c 7 words
head -n -3 words
tail -n 2 words
tail -n +8 words
tail -c 5 words
tail words story
wc story
wc -l words story utf8
wc -c bytes
wc -m utf8
wc -L story
wc -w < story
cp words copy; cat copy; ls -l copy | cut -c1-10
cp -p script copy; ls -ln copy
cp -r dir copy; find copy | sort
cp -a dir copy; ls -lAnR copy
cp words dir/a dir/sub; ls dir/sub
cp words nothing/x
cp dir copy
cp -r dir dir/sub
cp link copy; ls -l copy | cut -c1-10; cp -d link copy2; readlink copy2
cp -i words story < words
cp -f words story; cmp words story
mv words moved; ls words moved
mv words story dir; ls dir words story
mv dir moved; ls moved
mv nothing x
mv words nothing/x
mv dir dir/sub/x
mv -n words story; wc -l story
rm words; ls words
rm dir
rm -r dir; ls dir
rm -f nothing; rm nothing
rm -rf dir words nothing; ls
rmdir dir/empty-dir; ls dir
rmdir dir
rmdir words
rmdir -p dir/sub/x
mkdir new; ls -ld new | cut -c1-10
mkdir -p new/a/b/c; find new
mkdir -m 750 new; stat -c %a new
mkdir dir
mkdir nothing/x
mkdir words/x
mkdir new; rmdir new; ls new
ln words hard; stat -c '%h %s' words hard; echo more >> hard; tail -n 1 words
ln -s words soft; readlink soft; cat soft
ln -s x dir; ls -l dir/x | cut -c1-10
ln words story
ln -f words story; cmp words story
ln -sf nowhere link; readlink link
ln dir hard
ln nothing x
link words hard; stat -c %h hard
unlink words; ls words
unlink dir
readlink link
readlink words
readlink -f dirlink/sub/../a
readlink -f nothing/x
realpath dirlink/a . ..
realpath nothing/x
touch new; stat -c '%s %a' new
touch -d '2010-01-02 03:04:05' words; stat -c '%y %x' words
touch -r words story; stat -c %Y story
touch -c nothing; ls nothing
touch nothing/x
touch -d @1000000000 link; stat -c %Y link words
touch -h -d @1000000000 link; stat -c %Y link words
chmod 640 words; stat -c %a words
chmod u+x,g-r,o=w words; stat -c '%a %A' words
chmod -R go-rwx dir; ls -lanR dir | cut -c1-10
chmod a+X dir words; stat -c %a dir words
chmod +t,u+s dir; stat -c '%a %A' dir
chmod 644 nothing
chmod 755 dangling
chmod -c 600 words
chown 1:2 words; stat -c '%u %g %U %G' words
chown -R nobody:nobody dir; ls -lR dir | cut -c1-40
chown daemon: words; stat -c %U:%G words
chown 5 setuid; stat -c '%a %u' setuid
chown -h 7 link; stat -c %u link words
chown nosuchuser words
chgrp tty words; stat -c %G words
chgrp 55 nothing
stat -c '%n %s %b %B %a %A %F %h %u %g %Y' words dir link bytes empty dangling dir/empty-dir
stat -L -c '%n %s %F' link dirlink
stat -c '%F %t %T' /dev/null /dev/zero /dev/tty
stat -c %N link words
stat nothing
stat -t words | cut -d ' ' -f 1-3
du dir
du -a dir | sort
du -s dir words
du -k noise
du -sh noise dir
du -c dir noise
du nothing
find dir | sort
find . -name '*.txt' | sort
find . -type f | sort
find . -type l | sort
find . -type d | sort
find . -iname 'WORDS'
find . -empty | sort
find . -size +3 | sort
find . -size -10c | sort
find dir -maxdepth 1 | sort
find dir -mindepth 2
find . -perm 600
find . -user nobody
find . -newer words
find . -mtime +1000 -name 'n*' | sort
find . -path './dir/*' | sort
find . -name 'w*' -o -name 'e*' | sort
find . ! -type d -name '[a-d]*' | sort
find dir -type f -print0 | tr '\\0' '\\n' | sort
find words story -exec wc -l {} ';'
find words story -exec wc -l {} +
find dir -name '*.txt' -delete; find dir | sort
find . -links +1 | sort
find nothing
find dir -depth | sort -r | head -n 1
find dir -prune
find . -regex '.*/st.*' | sort
tree dir
tree -L 1 .
install -m 750 words installed; stat -c %a installed
install -d -m 700 a/b; stat -c %a a a/b
install -o 3 -g 4 words installed; stat -c '%u %g' installed
truncate -s 5 words; cat words
truncate -s 100 new; wc -c new; od new
truncate -s +10 words; wc -c words
sync
sync words
fsync words
basename /a/b/c.txt
basename /a/b/c.txt .txt
basename /
basename -a a/b c/d
basename
dirname /a/b/c
dirname a
dirname /
dirname a/b/ /x
busybox pwd
cd dirlink; pwd -P
cd /bin/..; pwd
mountpoint /
mountpoint /t
mktemp /tmp/abc.XXXXXX | wc -c
mktemp -d /tmp/abc.XXXXXX | wc -c
mktemp -u x.XXXXXX | cut -c1-2
mktemp /nothing/x.XXXXXX | wc -c
shred -u -n 1 words; ls words
which ls awk
which nothing
run-parts --list dir
# Text
sort words
sort -r words
sort -u words
sort -f words
sort -n numbers
sort -rn numbers
sort -g numbers
sort -t , -k 2 -n pairs.csv
sort -t , -k 1,1 -k 2,2r pairs.csv
sort -k 2 table
sort -c words
sort -c -n empty
sort -o words words; cat words
sort -m words words
sort -s -k 1,1 pairs.csv
sort -z words
sort nothing
uniq words
sort words | uniq -c
sort words | uniq -d
sort words | uniq -u
uniq -i words
uniq -f 1 table
sort words | uniq -c | sort -rn | head -n 1
cut -f 1 table
cut -f 2- table
cut -d , -f 1,3 pairs.csv
cut -c 2-4 words
cut -b 1 utf8 | wc -c
cut -s -d , -f 2 pairs.csv words
cut words
paste words numbers
paste -s words
paste -d ,: words numbers table
paste - - < words
tr a-z A-Z < words
tr -d aeiou < words
tr -s p < words
tr -c 'a-z\\n' _ < story
tr '[:lower:]' '[:upper:]' < story
tr '\\t' ' ' < table
tr
expand table
expand -t 4 story
unexpand -a story | cat -A
fold -w 20 story
fold -s -w 30 story
fold -b -w 5 words
nl story
nl -b a story
comm words story
sort words > a; sort -u words > b; comm a b
sort words > a; sort -u words > b; comm -12 a b
grep a words
grep -n fig words
grep -c apple words
grep -v apple words
grep -i foo story
grep -w foo story
grep -o 'b[a-z]*' story
grep -l apple words story numbers
grep -L apple words story numbers
grep -r deep dir
grep -r b dir | sort
grep -E 'fig|pear' words
grep -F . numbers
grep -x fig words
grep -A 1 -B 1 cherry words
grep -C 1 -n cherry words
grep -m 1 apple words
grep -q apple words
grep -q nothing words
grep nothing words
grep apple nothing words
grep -s apple nothing
grep -h fig words link
grep -e fig -e pear words
grep -f empty words
grep '^$' story
grep '[[:digit:]]' table
grep 'a\\(p\\)\\1' words
grep -z o words | wc -c
grep x bytes
grep '(' words
grep -E '(' words
egrep 'an+' words
fgrep a.b words
sed s/a/X/ words
sed s/a/X/g words
sed -n 2,4p words
sed 2d words
sed '$d' words
sed '/fig/d' words
sed -n '/banana/,/Date/p' words
sed 's/\\(.\\)\\(.\\)/\\2\\1/' words
sed -E 's/(a)(p+)/<\\1|\\2>/' words
sed 's/apple/&&/;s/fig/F/' words
sed '1i first' words
sed '$a last' words
sed '3c third' words
sed = words
sed -n '$=' words
sed y/abc/xyz/ words
sed 's/a/X/2' words
sed -i s/apple/orange/ words; cat words
sed '/^$/d;s/foo/bar/gI' story
sed -n '/foo/{s/foo/X/p}' story
sed 'N;s/\\n/ /' words
sed '1~2d' words
sed 1q words
sed 's/x/y/w out' words; cat out
sed -s -n 1p words story
sed ':a;N;$!ba;s/\\n/,/g' words
sed 's/a/b' words
sed p nothing
awk '{print $1}' table
awk -F, '{s+=$2} END {print s, NR}' pairs.csv
awk 'BEGIN {printf "%5.2f|%-5s|%05d|%x|%e\\n", 3.14159, "ab", 42, 255, 12345.678}'
awk 'NR==2,NR==4' words
awk '/foo/{c++} END{print c}' story
awk '{print length($0), toupper($0)}' words
awk '{a[$1]++} END{for (k in a) print a[k], k}' words | sort
awk 'BEGIN{print substr("hello",2,3), index("hello","l"), split("a:b:c",x,":"), x[3]}'
awk 'BEGIN{s="hello world"; gsub(/o/,"0",s); print s; print match(s,/w.r/), RSTART, RLENGTH}'
awk 'BEGIN{print sin(1), exp(1), log(10), int(-3.7), 2**10, 7%3}'
awk 'function f(n){return n<2?n:f(n-1)+f(n-2)} BEGIN{print f(20)}'
awk 'BEGIN{while((getline l < "words")>0) n++; print n}'
awk 'BEGIN{"echo hi" | getline x; print x}'
awk 'BEGIN{print "b\\na" | "sort"}'
awk 'BEGIN{print ENVIRON["HOME"], ARGC, ARGV[1]}' x
awk 'BEGIN{exit 3}'
awk 'BEGIN{print 1==1.0, "a"<"b", "10"<"9", 10<9}'
awk 'BEGIN{print systime()>1000000000, strftime("%Y-%m-%d", 0)}'
awk -v x=5 'BEGIN{print x*x > "out"; close("out"); getline y < "out"; print y}'
awk '{print' words
awk 'BEGIN{print 1e300*1e300, -log(0), 0.1+0.2, 100000000000000000000}'
diff words words
diff story story2
diff -u story story2 | tail -n +3
diff -q story story2
diff -b story story2
diff -r dir dir
cp -r dir dir2; echo x >> dir2/a; rm dir2/b.txt; diff -r dir dir2
diff words nothing
diff -i words story | head -n 3
cmp words words
cmp words story
cmp -s words story
cmp -l words story 2> /dev/null | head -n 5
cmp words nothing
dos2unix < dos | od -c
unix2dos < words | od -c | head -n 3
dos2unix dos; od -c dos
strings bytes
strings -n 20 bytes
strings -t x bytes
more words
less words
seq 5
seq 2 5
seq 1 3 10
seq 5 -2 0
seq -w 8 11
seq -s , 4
seq 0.5 0.25 1.5
seq 3 1
seq x
shuf words | sort
shuf -i 5-5
shuf -n 3 words | wc -l
shuf -e a b c | sort
yes | head -n 3
yes a b | head -n 2
tee copy < words | tail -n 1; cat copy
tee -a words < numbers > /dev/null; wc -l words
tee nothing/x < words | wc -l
xargs < words
xargs -n 2 < words
xargs -n 3 echo a < words
xargs -I {} echo '<{}>' < words
xargs -r echo x < empty
xargs echo x < empty
xargs -t -n 5 echo < words
xargs -0 < words
echo 1 2 3 4 | xargs -P 2 -n 1 echo | sort
echo x | xargs false
echo x | xargs nothing-like-this
busybox printf 'a b\\n"c d" e\\n' | xargs -n 1
# Numbers and other data
expr 1 + 2 '*' 3
expr 10 / 3
expr 10 % 3
expr 5 '>' 3
expr 5 '<' 3
expr length hello
expr substr hello 2 3
expr index hello l
expr hello : 'h\\(.*\\)o'
expr hello : 'h.*'
expr a = a '&' 0
expr 1 / 0
expr 1 +
expr
factor 12 97 1000000007 360360 18446744073709551557
factor x
bc < numbers
echo 'scale=20; 4*a(1)' | bc -l
echo '2^200; sqrt(2); 10%3; 5>3' | bc
echo 'define f(x){if(x<2) return 1; return x*f(x-1);} f(30)' | bc
echo 'obase=16; 255; ibase=2; 1011' | bc
echo '1/0' | bc
dc -e '2 3 + p 10 k 2 v p 16 o 255 p'
dc -e '[la1+dsa*pla10>y]sy0sa1lyx'
busybox printf '%s %d %5.1f %x %o %c|%-6s|%06d\\n' abc 42 3.14159 255 8 xyz ab 42
busybox printf '%s\\n' a b c
busybox printf 'a\\tb\\101\\x41\\n'
busybox printf '%b' 'x\\ny\\n'
busybox printf '%d\\n' 0x1f 017 "'A"
busybox printf '%d\\n' abc
busybox printf '%q\\n' x
busybox printf
busybox echo a b
busybox echo -n a
busybox echo -e 'a\\tb\\nc\\0101'
busybox echo -E 'a\\tb'
busybox echo
busybox test 1 -eq 1
busybox test 1 -gt 2
busybox test -f words -a -d dir
busybox test -f nothing
busybox test -L link
busybox test -x script
busybox test -s empty
busybox test words -nt story
busybox test -u setuid
busybox test a = b -o x = x
busybox test '(' a = a ')'
busybox test 1 -eq x
busybox [ -r words ]
busybox [ -r words
busybox [[ a = a ]]
busybox true
busybox false
true && echo yes || echo no
false && echo yes || echo no
sleep 0.05; echo done
sleep x
usleep 1000; echo done
date -d @0
date -u -d '2001-02-03 04:05:06' +%s
date -d @1000000000 '+%Y-%m-%d %H:%M:%S %a %b %j %U %p %I %%'
date -d @1000000000 -R
date -d @1000000000 -Iseconds
date -r words
date -d '2001-02-03' +%A
date -d nonsense
cal 2 2024
cal 2023 | head -n 12
cal 9 1752
od words
od -c no-newline
od -x bytes | head -n 3
od -An -tx1 -N 20 bytes
od -t d2 bytes | tail -n 2
od -j 1000 bytes
hexdump words
hexdump -C bytes | head -n 5
hexdump -n 10 -e '4/1 "%02x " "\\n"' bytes
hd no-newline
xxd words | head -n 3
xxd -p no-newline
xxd -p no-newline | xxd -r -p
xxd -l 16 -c 8 bytes
md5sum words bytes empty
md5sum words > sums; md5sum -c sums
md5sum words > sums; echo x >> words; md5sum -c sums
sha1sum words
sha256sum noise words
sha256sum < bytes
sha384sum words
sha512sum noise
sha3sum words
sha3sum -a 256 bytes
cksum words bytes empty
sum words noise
sum -s words
base64 bytes | tail -n 3
base64 words | base64 -d | cmp - words
base64 -w 20 words
echo '!!!' | base64 -d
uuencode words name
uuencode -m words name
uuencode words name | uudecode -o - | cmp - words
split -l 4 words; ls xaa xab xac; cat xab
split -b 50000 noise part.; cat part.aa part.ab part.ac part.ad | cmp - noise
dd if=words of=out bs=4 count=3 2> /dev/null; cat out
dd if=words bs=1 skip=5 count=6 2>&1 | head -n 3
dd if=words of=story conv=notrunc bs=10 seek=1 count=1 status=none; head -c 30 story
dd if=words conv=ucase status=none
dd if=/dev/zero bs=1k count=3 status=none | wc -c
dd if=noise bs=64k status=none | md5sum
dd if=nothing
dd if=words bs=x
getopt ab:c -a -b 1 x -c
getopt -o ab: -l long,arg: -- -a --arg=1 -b2 file --long
getopt a -x
ipcalc -n -b -m 192.168.1.77/26
ipcalc -p 10.0.0.0 255.255.0.0
cryptpw -m sha256 -S saltsalt secret
cryptpw -m sha512 -S saltsalt secret
cryptpw -m md5 -S saltsalt secret
mkpasswd -m des -S ab secret
uuidgen | wc -c
# Archives
gzip words; ls words.gz; gunzip words.gz; cat words
gzip -c words | gunzip
gzip -c words | zcat | cmp - words
gzip -k noise; ls -l noise noise.gz | cut -c1-10; gunzip -c noise.gz | cmp - noise
gzip -9 -c story | gzip -d
gzip -t words
gzip words story; zcat words.gz story.gz | wc -l
gunzip words
gunzip nothing.gz
bzip2 words; ls words.bz2; bunzip2 words.bz2; cat words
bzip2 -c noise | bzcat | cmp - noise
bzip2 -c story | md5sum
bunzip2 < words
lzop -c words | lzop -dc | cmp - words
lzop words; ls words.lzo; unlzop -c words.lzo
lzopcat words
echo ${XZ} | base64 -d | unxz
echo ${XZ} | base64 -d > x.xz; xzcat x.xz; unxz x.xz; cat x
unxz < words
echo ${LZMA} | base64 -d | unlzma
echo ${LZMA} | base64 -d > x.lzma; lzcat x.lzma
lzcat < words
unlzma < empty
echo ${ZIP} | base64 -d > x.zip; unzip -l x.zip; unzip x.zip; cat hello.txt
echo ${ZIP} | base64 -d > x.zip; unzip -p x.zip hello.txt
unzip words
tar -cf x.tar words dir; tar -tf x.tar | sort
tar -cf x.tar dir link script; tar -tvf x.tar | sort -k 6
tar -cf x.tar dir script private; mkdir out; tar -xf x.tar -C out; ls -lnR out | cut -c1-42
tar -czf x.tgz words story; tar -tzf x.tgz; tar -xzOf x.tgz words
tar -cjf x.tbz words; tar -tjf x.tbz
tar -cf - words | tar -xOf - | cmp - words
tar -czf x.tgz noise; rm noise; tar -xf x.tgz; md5sum noise
tar -cf x.tar --exclude sub dir; tar -tf x.tar | sort
tar -cf x.tar nothing words; tar -tf x.tar
tar -xf words
tar -tf nothing
tar -cf - /t/words 2> /dev/null | md5sum
find dir words | sort | cpio -o -H newc 2> /dev/null | cpio -t
find words story | cpio -o -H newc > x.cpio; mkdir out; cd out; cpio -i < ../x.cpio; cmp words ../words
pipe_progress < words
# The system
env -i A=1 env -i B=2 env
env -i A=1 B=2 env
env -u HOME env | grep HOME
env A=1 printenv A
env nothing-like-this
printenv HOME TZ
printenv NOTHING
id
id -u
id -un
id -Gn
id nobody
id nosuchuser
groups
whoami
hostname
hostid
uname -n
nproc
nproc --ignore 5
tty
tty -s
stty
stty size
nohup echo hi
nice echo hi
busybox kill -l
busybox kill -l 15
busybox kill -l TERM
busybox kill 999999
busybox kill -9
busybox kill -0 999999
clear
reset
ttysize
add-shell /bin/new; tail -n 1 /etc/shells; remove-shell /bin/new; tail -n 1 /etc/shells
makemime -c text/plain words | sed -E 's/[0-9]+-[0-9]+-[0-9]+/X/'
df /dev/shm
df -h /dev/shm
df -T /dev/shm | tail -n 1
df /nothing
stat -f -c '%l %s %n' /dev/shm
free | head -n 1
uptime | tr -d 0-9:. | sed 's/.*,  load/load/'
sysctl kernel.ostype; sysctl -n kernel.hostname; sysctl nothing.here; echo $?

# Processes
timeout 0.2 sleep 5; echo $?
timeout -s KILL 0.2 sleep 5; echo $?
timeout -k 0.2 0.2 sh -c 'trap "" TERM; while :; do sleep 0.1; done'; echo $?
timeout 5 sh -c 'exit 3'; echo $?
timeout 5 nothing-like-this; echo $?
timeout
time -f '%C: %x' sh -c 'exit 3'
time -f '%e' sleep 0 2>&1 | wc -l
setsid sh -c 'ps -o pid,sid,comm | grep -w sh | awk "\\$1 == \\$2 && \\$1 != 1 { print \\"a session of its own\\" }"' | tail -n 1
sleep 5 & pgrep -x sleep | wc -l; pkill -x sleep; sleep 0.1; wait $!; echo $?
sleep 5 & sleep 0.1; test "$(pidof sleep)" = $! && echo found; killall sleep; sleep 0.1; wait $!; echo $?
killall nothing-like-this; echo $?
pgrep nothing-like-this; echo $?
pidof nothing-like-this; echo $?
sleep 5 & ps -o ppid,comm | grep -c sleep; kill $!
ps -o pid,args | head -n 1
top -b -n 1 | grep '^ *PID'
echo two > /proc/self/fd/1
sleep 5 < words & sleep 0.1; test "$(fuser words | tr -d ' ')" = $! && echo found; fuser -k words > /dev/null; echo $?
fuser words; echo $?
timeout 0.5 watch -t echo hello | cat -v

# Pipes with names
mkfifo pipe; ls -l pipe | cut -c 1-20; echo through > pipe & cat pipe
mkfifo -m 600 pipe; stat -c '%A %F %n' pipe; mkfifo pipe
mknod pipe p; test -p pipe && echo yes; wc -c < pipe & echo 12345 > pipe; wait
mknod zero c 1 5; ls -l zero | cut -c 1-46; head -c 3 zero | od -c
mknod
mkfifo nothing/pipe

# Network
nc -l -p 4000 > got & sleep 0.2; echo hello | nc 127.0.0.1 4000; wait; cat got
nc -l -p 4001 -e cat & sleep 0.2; printf 'one\\ntwo\\n' | nc -w 1 127.0.0.1 4001
nc 127.0.0.1 1; echo $?
nc -l -p 4002 & sleep 0.2; netstat -tln; kill $!
printf 'HTTP/1.0 200 OK\\r\\nContent-Length: 6\\r\\n\\r\\nhello\\n' | nc -l -p 4003 > got & sleep 0.2; wget -q -O - http://127.0.0.1:4003/a/b?c=d; cat got
printf 'HTTP/1.0 404 Not Found\\r\\n\\r\\n' | nc -l -p 4004 > got & sleep 0.2; wget -O - http://127.0.0.1:4004/; echo $?
printf 'HTTP/1.0 200 OK\\r\\nContent-Length: 6\\r\\n\\r\\nhello\\n' | nc -l -p 4005 > got & sleep 0.2; wget -q --header 'X-Test: yes' --post-data a=1 -O out http://user:pass@127.0.0.1:4005/; cat got out
wget http://127.0.0.1:1/; echo $?
wget ftp://127.0.0.1:1/; echo $?
wget -q nothing://here
sleep 5 | nc -l -p 4006 > /dev/null & sleep 0.2; wget -T 1 -O - http://127.0.0.1:4006/; echo $?
ping -c 2 -i 0.1 127.0.0.1 | sed 's/[0-9./]* ms/N ms/'
ping -c 1 -s 8 -q localhost | head -n 4
ping -c 1 nothing.invalid; echo $?
ping6 -c 1 ::1 | sed 's/[0-9./]* ms/N ms/'
nslookup nothing 127.0.0.1 2>&1 | tail -n 1

# Help
ls --help
cat --help
busybox nosuchapplet
`.trim().split('\n').filter((line) => line && !line.startsWith('# '));
