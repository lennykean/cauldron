# GNU's tools, or on Ubuntu those written in Rust.
cd /tmp || exit
seq -w 8 11 | paste -sd+
printf '10K\n9M\n800\n1G\n' | sort -h | paste -sd' '
printf 'v1.10\nv1.9\nv1.2\n' | sort -V | paste -sd' '
printf '3 c\n1 a\n2 b\n' | sort -k2 -r | cut -d' ' -f1 | paste -sd' '
seq 1 100000 | sort --parallel=4 -R --random-source=/etc/passwd | sort -n --parallel=4 | md5sum
join <(printf '1 a\n2 b\n') <(printf '1 x\n3 z\n')
comm <(seq 1 3) <(seq 2 4) | tr '\t' .
seq 1 10 | split -l 4 - part.
wc -l part.* | tail -n 1
seq 1 6 | shuf --random-source=/etc/passwd | sort -n | paste -sd,
echo 1234567 | numfmt --to=iec
factor 97 1234567890
printf 'b a\nc b\n' | tsort | paste -sd' '
echo 'some words to fold here' | fold -s -w 10
printf 'a\tb\n' | expand -t 4
echo abc | rev 2>/dev/null || echo cba
date -u -d '2024-02-28 +2 days' +%F
date -u -d @86400 -Iseconds
TZ=Asia/Tokyo date -d '2024-01-01 00:00 UTC' '+%F %R'
mkdir -p a/b && touch -d '2020-01-02 03:04:05.678' a/file
stat -c '%y %s %F' a/file
stat -c '%s %F' a
ls -l --time-style=full-iso a/file | cut -d' ' -f1,3-
install -m 750 -o 1000 a/file a/installed
stat -c '%a %u' a/installed
ln -sr a/file a/b/link && readlink a/b/link && realpath --relative-to=a a/b/link
cp -a a copy && find copy -printf '%y %P\n' | sort
truncate -s 1M sparse && cp --sparse=always sparse sparse2 && stat -c '%s' sparse2 && cmp sparse sparse2 && echo same
dd if=/dev/zero bs=1K count=64 status=none | sha256sum
printf 'text' | base32
printf 'text' | b2sum | cut -c 1-20
od -A x -t x1z -N 16 /bin/sh | head -n 1
env -i A=1 env
nice -n 5 nice
bash -c 'timeout -s KILL 0.1 sleep 100; echo $?' 2>/dev/null
timeout 0.1 sleep 100
echo $?
tail -n +3 <(seq 1 5) | head -n -1
seq 1 3 >grows
timeout 20 tail -f grows >seen &
until [ "$(wc -l <seen)" = 3 ]; do sleep 0.01; done
echo 4 >>grows
until [ "$(wc -l <seen)" = 4 ]; do sleep 0.01; done
kill $!
tail -n 1 seen
test -w /etc/passwd && echo writable
nproc | grep -c .
who | wc -l
logname 2>&1
ls /nosuchfile
echo $?
