import { commands, sh } from '../src/commands.ts';

export default [
  commands(['alpine', 'busybox'], {
    // A single process, without a shell.
    true: ['true'],
    false: ['false'],
    echo: ['echo', 'hello', 'world'],
    'read-file': ['cat', '/etc/group'],
    input: { run: ['cat'], input: 'one\ntwo\n' },
    uname: ['uname', '-s', '-m'],

    // Only the shell.
    'exit-code': 'exit 42',
    printf: sh`printf '%05d %x %-6s|\n' 42 255 text`,
    arithmetic: 'echo $((6 * 7)) $((2 ** 10)) $((1 << 40)) $((-17 % 5)) $((0x1f))',
    loop: 'i=0; while [ $i -lt 10000 ]; do i=$((i + 1)); done; echo $i',
    expansion: sh`
      name=archive.tar.gz
      echo "\${name%%.*} \${name#*.} \${#name} \${missing:-default} \${name:+set}"
      set -- a 'b c' d
      echo "$# $2"
      for word in "$@"; do echo "[$word]"; done
    `,
    functions: sh`
      add() { local sum=$(($1 + $2)); echo $sum; return 3; }
      add 40 2
      echo $?
    `,
    'here-document': sh`
      what=world
      cat <<END
      hello $what
      END
    `,

    // More than one process.
    'not-found': 'nosuchprogram; echo $?',
    'not-executable': 'cd /tmp; echo text >file; ./file; echo $?; /etc/passwd; echo $?',
    environment: { run: 'env | sort', env: ['GREETING=hello world', 'EMPTY='] },
    substitution: 'echo "$(echo inner; echo lines)" "`pwd`"',
    pipe: 'echo hello | tr a-z A-Z',
    'pipe-long': sh`seq 1 1000 | grep 7 | sed 's/7/x/g' | sort -r | head -n 5 | cat -n`,
    'pipe-broken': 'yes | head -n 3; echo $?',
    redirection: sh`
      cd /tmp
      echo one >file
      echo two >>file
      cat <file
      ls /nosuchfile 2>errors || echo "failed: $(wc -l <errors)"
      { echo out; echo err >&2; } 2>&1 >/dev/null
      exec 3>third; echo three >&3; exec 3>&-; cat third
    `,
    'background-wait': sh`
      cd /tmp
      { until [ -e go ]; do sleep 0.01; done; echo child; } &
      echo parent; touch go; wait; echo done
      (exit 3) & wait $!; echo $?
    `,
    trap: sh`
      trap 'echo got TERM' TERM
      trap 'echo bye' EXIT
      kill -TERM $$
      echo after
    `,
    // The shell only says "Terminated" if the job was still alive when it began to wait.
    kill: sh`
      { sleep 100 & kill $!; wait $!; echo $?
      sleep 100 & kill -KILL $!; wait $!; echo $?
      sleep 100 & kill -0 $! && echo alive; kill -INT $!; kill $!; wait $!; echo $?; } 2>/dev/null
      kill -0 12345 || echo $?
    `,
    'stop-continue': sh`
      sleep 0.2 & pid=$!
      kill -STOP $pid
      while ! grep -q 'State:.T' /proc/$pid/status; do sleep 0.01; done; echo stopped
      kill -CONT $pid; wait $pid; echo $?
    `,
    timeout: 'timeout 1 sleep 100; echo $?; timeout 100 echo fast; echo $?',
    'process-list': sh`
      sleep 100 & sleep 200 &
      until [ $(ps -o args | grep -c '^sleep') = 2 ]; do sleep 0.01; done; ps -o args | grep '^sleep' | sort
    `,

    // Files.
    'file-times': sh`
      cd /tmp
      touch -d '2024-02-29 12:34:56' old; touch new
      stat -c '%n %s %y' old
      [ new -nt old ] && echo newer
      cp -p old copy; stat -c '%n %y' copy
    `,
    'file-modes': sh`
      cd /tmp; umask 027
      touch file; mkdir folder; stat -c '%a %A %n' file folder
      chmod 4755 file; chmod g+s,o+t folder; stat -c '%a %A %n' file folder
      chown 1000:2000 file; stat -c '%u:%g %a' file
    `,
    links: sh`
      cd /tmp; echo text >file
      ln file hard; ln -s file soft; ln -s nowhere broken; mkdir -p a/b; ln -s ../../file a/b/up
      stat -c '%h %n' file hard; readlink soft; readlink broken; cat soft a/b/up; cat broken
      readlink -f a/b/up; rm file; cat hard; cat soft
    `,
    'copy-move-remove': sh`
      cd /tmp; mkdir -p from/x/y; echo 1 >from/one; echo 2 >from/x/two; ln -s one from/link; mkfifo from/x/y/fifo
      cp -a from to; mv to/x to/z; find to | sort; rm -r from; ls; rmdir to; echo $?
    `,
    'image-files': sh`ls -l --full-time /etc | grep ^- | grep -v -E ' (host.*|resolv.conf)$'`,
    find: sh`
      cd /tmp; mkdir -p a/b/c; touch a/1.txt a/b/2.txt a/b/c/3.log; ln -s /etc a/etc
      find a -name '*.txt' | sort
      find a -type f -exec basename {} \; | sort
      find a -type d -print0 | xargs -0 -n 1 echo dir | sort
      find a -name 3.log -delete; find a -type l
    `,
    xargs: sh`seq 1 10 | xargs -n 4 echo; seq 1 6 | xargs -P 3 -I {} sh -c 'echo $(({} * {}))' | sort -n`,
    tee: 'cd /tmp; echo text | tee a b | tr t T; cat a b',
    fifo: 'cd /tmp; mkfifo fifo; cat fifo & echo through the pipe >fifo; wait',

    // Text and data.
    'text-tools': sh`
      printf 'b 2\na 10\nc 1\na 3\n' >/tmp/data; cd /tmp
      sort data; sort -k2 -n data; cut -d' ' -f1 data | sort | uniq -c
      awk '{ sum[$1] += $2 } END { for (key in sum) print key, sum[key] }' data | sort
      sed -n '2,3p;$s/a/last/p' data; grep -c a data; wc data; tr -d '\n' <data; echo; tac data; paste data data
    `,
    awk: sh`
      seq 1 100 | awk '{ sum += $1; squares += $1 * $1 } END { printf "%d %d %.4f\n", sum, squares, sqrt(squares) }'
      awk 'BEGIN { for (i = 0; i < 5; i++) printf "%.3f ", sin(i); print toupper("ok"), substr("string", 3), length("four") }'
    `,
    checksums: sh`seq 1 100000 >/tmp/data; cd /tmp; for sum in md5sum sha1sum sha256sum sha512sum cksum; do $sum data; done`,
    gzip: sh`
      cd /tmp; seq 1 50000 >data; md5sum data; gzip -k data; gunzip -c data.gz | md5sum
      bzip2 -k data; bunzip2 -c data.bz2 | md5sum; echo not zipped | gunzip; echo $?
    `,
    tar: sh`
      cd /tmp; mkdir -p from/sub; seq 1 5000 >from/a; echo b >from/sub/b; ln -s a from/link; chmod 600 from/a
      tar czf all.tgz from; tar tzf all.tgz | sort; mkdir to; tar xzf all.tgz -C to
      diff -r from to/from && echo same; stat -c '%a %n' to/from/a; readlink to/from/link
    `,
    dd: sh`
      cd /tmp; dd if=/dev/zero of=zeros bs=1M count=20 2>/dev/null; md5sum zeros
      printf 0123456789 >digits; dd if=digits bs=1 skip=3 count=4 2>/dev/null; echo
      printf XY | dd of=digits bs=1 seek=5 conv=notrunc 2>/dev/null; cat digits; echo
      dd if=/dev/urandom bs=1000 count=10 2>/dev/null | wc -c; truncate -s 5 digits; cat digits; echo
    `,
    'diff-patch': sh`
      cd /tmp; seq 1 10 >old; sed 's/5/five/' old >new; diff old new; diff -u old new | tail -n +3 >change
      cat change; patch old change; cmp old new && echo same
    `,
    encodings: sh`
      printf 'caf\303\251 \001\377' | od -c; echo hello | hexdump -C; printf 'some text' | base64; echo c29tZSB0ZXh0 | base64 -d
    `,
    dates: sh`
      date -u -d @0 '+%F %T'; date -u -d '2024-02-29 12:00' +%s; TZ=EST5EDT date -d @1720000000 '+%F %T %Z'
    `,

    // What the system says about itself.
    id: 'id; id nobody; whoami',
    user: { run: 'id; touch /etc/file; touch /tmp/file; stat -c %u:%g /tmp/file', user: '1000:2000' },
    'add-user': sh`
      adduser -D -u 1234 joe; su joe -c 'id; whoami; cd; pwd; touch file; cat /etc/shadow; stat -c %U:%G file'
    `,
    hostname: 'hostname; cat /etc/hostname; echo $HOSTNAME',
    'proc-self': sh`
      grep -E '^(Name|State|Uid|Gid|Threads):' /proc/self/status; tr '\0' ' ' </proc/self/cmdline; echo
      for link in exe cwd root; do readlink /proc/self/$link; done; cat /proc/self/comm
    `,
    'proc-1': sh`cat /proc/1/comm; ls -l /proc/self/fd | grep -c pipe; cat /proc/sys/kernel/ostype`,
    memory: sh`free | awk '/Mem/ { print ($2 > 1000 && $3 > 0 && $4 > 0) ? "sane" : $0 }'; grep -c -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal):' /proc/meminfo`,
    uptime: { run: 'uptime', replace: [[/\d+/g, 'N'], [/ up .*, *load/, ' up N, load']] },
    // Sorted, because a few KB of memory decide which one is first.
    top: { run: `cd /tmp; top -bn1 >top; head -n 4 top; tail -n +5 top | awk '{ print $3, $4, $9 }' | sort`, replace: [[/ +/g, ' '], [/[\d.]+/g, 'N']] },
    mounts: sh`mount | grep -E ' on (/|/proc|/dev|/dev/pts|/dev/shm|/sys) type' | awk '{ print $3 }' | sort; grep -c ' / ' /proc/mounts`,
    df: sh`df -P / | awk 'NR == 2 { print ($2 > 1000 && $4 > 1000) ? "sane" : $0, $6 }'; df /dev/shm | tail -n 1 | awk '{ print $6 }'`,
    devices: sh`
      ls -l /dev/null /dev/zero /dev/full /dev/random /dev/urandom /dev/tty | awk '{ print $1, $5, $6, $NF }'
      readlink /dev/stdin; readlink /dev/fd; echo x >/dev/null; echo x >/dev/full; head -c 4 /dev/zero | od -c
    `,

    // Terminals.
    terminal: { run: 'tty; stty size; [ -t 0 ] && [ -t 1 ] && echo yes', terminal: true },
    'no-terminal': 'tty; stty size; [ -t 0 ] || echo no',
    'terminal-settings': { run: 'stty -a; stty raw -echo; stty -a', terminal: true },
    // Tab completes the name, ^A goes to the start of the line, ^C ends the program, ^D the shell.
    interactive: {
      run: ['sh'],
      env: ['PS1=$ ', 'TERM=xterm'],
      typing: [
        { after: '$ ', type: 'echo one\n' },
        { after: 'one\r\n', type: 'cho two\x01e\n' },
        { after: 'two\r\n', type: 'cat /etc/passw\t | head -n 1\n' },
        { after: 'root:x', type: '\x1b[A\x1b[A\n' },
        // Says when it gets the keys, and not the shell.
        { after: 'two\r\n', type: "sh -c 'echo started; exec sleep 100'\n" },
        { after: 'started\r\n', type: '\x03' },
        { after: '$ ', type: 'echo $?\n' },
        { after: '130\r\n', type: '\x04' },
      ],
    },
    vi: {
      run: 'printf "one\\ntwo\\n" >/tmp/file; vi /tmp/file; cat /tmp/file',
      env: ['TERM=xterm'],
      // One key at a time, because it draws only when no other key waits.
      typing: [
        { after: '50%', type: 'dd' },
        { after: 'from [D]', type: 'p' },
        { after: 'from [D]', type: 'i' },
        { after: 'I /tmp/file [Modified]', type: 'x' },
        { after: 'xone', type: '\x1b' },
        { after: '- /tmp/file [Modified]', type: ':wq\n' },
      ],
    },
    more: { run: 'seq 1 50 | more', env: ['TERM=xterm'], typing: [{ after: '--More--', type: ' ' }, { after: '--More--', type: 'q' }] },
    'terminal-colors': { run: 'mkdir -p /tmp/a/folder; cd /tmp/a; touch file; ln -s file link; ls --color=auto; ls -1 | cat', terminal: true },

    // Connections.
    nc: sh`
      cd /tmp; nc -l -p 8080 >got & until echo hello | nc 127.0.0.1 8080 2>/dev/null; do sleep 0.05; done
      wait; cat got
    `,
    'wget-refused': 'wget -O - http://127.0.0.1:81/; echo $?',
    ping: { run: 'ping -c 2 -i 0.1 127.0.0.1', replace: [[/[\d./]+ ms/g, 'N ms']] },

    'nc-server': sh`
      cd /tmp; printf '#!/bin/sh\nread line; echo "you said $line"\n' >answer; chmod +x answer
      nc -lk -p 8080 -e ./answer 2>/dev/null & until echo first | nc 127.0.0.1 8080 2>/dev/null; do sleep 0.05; done
      for i in 1 2 3; do echo $i | nc 127.0.0.1 8080; done; kill $!
    `,

    // Times.
    processes: {
      benchmark: '200 processes, one after the other',
      run: 'i=0; while [ $i -lt 200 ]; do /bin/true; i=$((i + 1)); done; echo $i',
    },
    'shell-loop': {
      benchmark: 'A shell loop with 300,000 rounds',
      run: 'i=0; while [ $i -lt 300000 ]; do i=$((i + 1)); done; echo $i',
    },
    'many-files': {
      benchmark: 'Writes, packs and unpacks 1000 files',
      run: sh`
        cd /tmp; mkdir from to; i=0
        while [ $i -lt 1000 ]; do echo "file $i" >from/$i; i=$((i + 1)); done
        tar cf all.tar from; tar xf all.tar -C to; find to -type f | wc -l; rm -r from to
      `,
    },
    'pipe-data': {
      benchmark: 'Sends 100 MB through two pipes',
      run: 'dd if=/dev/zero bs=64k count=1600 2>/dev/null | cat | wc -c',
    },
  }),

  commands('busybox', {
    httpd: sh`
      mkdir -p www/cgi-bin; echo '<h1>hello</h1>' >www/index.html; printf '#!/bin/sh\necho "Content-Type: text/plain"; echo; echo "$REQUEST_METHOD $QUERY_STRING"\n' >www/cgi-bin/test; chmod +x www/cgi-bin/test
      httpd -p 127.0.0.1:8080 -h www; wget -q -O - http://127.0.0.1:8080/; wget -q -O - 'http://127.0.0.1:8080/cgi-bin/test?a=1'; wget -O - http://127.0.0.1:8080/missing; echo $?
    `,
    'every-program': 'busybox --list | wc -l; ls -l /bin/sh /bin/ls | cut -c 1-14; ln -s /bin/busybox /tmp/echo; /tmp/echo by another name',
  }),

  commands('alpine', {
    release: 'cat /etc/alpine-release; cat /etc/os-release',
    'apk-version': ['apk', '--version'],
    'apk-info': 'apk info | sort; apk info -e musl; apk info -e nosuchpackage; echo $?; apk info -L alpine-baselayout | sort | head -n 5',
    'apk-offline': 'apk add --no-network jq; echo $?',
  }),
  commands('alpine-packages', {
    'apk-add': sh`
      apk add --no-network --repositories-file /dev/null /packages/*.apk; echo '{"a": [1, 2]}' | jq -c '.a | map(. * 2)'; apk info -e jq; apk info -W /usr/bin/jq
      apk del jq; command -v jq; echo $?; apk info -e oniguruma
    `,
    'apk-audit': 'apk audit --system | sort | head -n 20; apk verify /packages/*.apk 2>&1 | sort',
  }),
];
