import { commands, sh } from '../src/commands.ts';

/** What bash prints when it waits for a line: earlier, the terminal itself would echo what somebody types. */
const PROMPT = '\x1b[?2004h$ ';

export default [
  commands(['debian', 'ubuntu'], {
    // A single process.
    true: ['true'],
    'bash-version': ['bash', '-c', 'echo $BASH_VERSION'],
    release: ['cat', '/etc/os-release'],
    uname: ['uname', '-sm'],
    id: ['id'],
    bash: 'bash bash.sh',
    'bash-processes': { run: 'bash processes.sh', replace: [[/ \d+ Killed/, ' N Killed']] },
    'bash-forks': 'bash forks.sh 2>&1',
    coreutils: 'bash coreutils.sh 2>&1',
    perl: 'perl perl.pl',
    // Our machine has no vdso: programs do not need one, and calls are cheap here.
    libraries: sh`ldd /bin/bash | grep -v vdso | sed 's/ (0x.*//'; getconf PAGESIZE; getconf GNU_LIBC_VERSION; getent passwd root; getent hosts 127.0.0.1; locale | head -n 2; iconv -f utf8 -t latin1 <<<ä | od -c`,

    // Files.
    'image-files': sh`ls -l --time-style=full-iso /etc | grep ^- | grep -v -E ' (host.*|resolv.conf)$' | awk '{ print $1, $3, $4, $5, $6, $9 }'`,
    find: sh`
      cd /tmp; mkdir -p a/b; touch a/{1..3}.txt a/b/4.txt; ln -s /nosuchfile a/broken
      find a -name '*.txt' -newer /etc/passwd | sort; find a -type f -exec stat -c %n {} + | sort; find a -xtype l
      find a -name '3*' -delete -print; find a -maxdepth 1 -printf '%f %y\n' | sort; find /usr/share -name '*.pm' 2>/dev/null | wc -l
    `,
    'grep-sed-awk': sh`
      grep -oP '(?<=root:)[^:]*' /etc/passwd; grep -rc root /etc/passwd /etc/group; grep -E -n '^(bin|sys)' /etc/passwd
      sed -E 's/^([a-z]+):.*:([0-9]+):.*/\2 \1/' /etc/passwd | head -n 3; cd /tmp; echo old >f; sed -i.bak 's/old/new/' f; cat f f.bak
      awk -F: '$3 < 5 { n++; s = s " " $1 } END { print n, s; printf "%.3f %s\n", exp(1), toupper("x") }' /etc/passwd
    `,
    tar: sh`
      cd /tmp; mkdir -p from/sub; seq 1 5000 >from/a; ln from/a from/hard; ln -s a from/soft; chmod 700 from/sub; touch -d 2020-01-01 from/a
      tar czf all.tgz from; tar tvzf all.tgz | sort -k6 | awk '{ print $1, $2, $4, $6, $7, $8 }' | sed 's/^\(d.*\) 2.*/\1/; s/^\(l.*\) 2[0-9-]*/\1 today/'
      mkdir to; tar xzf all.tgz -C to; stat -c '%h %a %y' to/from/a; diff -r from to/from && echo same
      gzip -l all.tgz | wc -l; tar cf - from | tar xf - -C to --strip-components=1; ls to
    `,
    'xargs-parallel': sh`seq 1 40 | xargs -P 8 -I {} bash -c 'echo $(({} * 2))' | sort -n | md5sum; printf '1 2\n3\n' | xargs -n 1 echo n; xargs false <<<x; echo $?`,

    // Users and permissions.
    useradd: sh`
      useradd -m -u 1234 -s /bin/bash joe; id joe; groupadd -g 3000 team; usermod -aG team joe; su joe -c 'id; cd; pwd; umask; cat /etc/shadow'
      runuser -u joe -- whoami; echo joe:secret | chpasswd && grep -c '^joe:\$' /etc/shadow; ls -ld /home/joe | cut -c 1-10; userdel -r joe; id joe
    `,
    user: { run: 'id; cd /tmp; touch f; stat -c %u:%g f; touch /f; kill -0 1 && echo own', user: '1000:1000' },
    limits: { run: 'ulimit -s; ulimit -n 100; ulimit -n; bash -c "ulimit -n"; unshare -m true; chroot / /bin/echo in a chroot; mount -t tmpfs none /mnt; echo $?' },
    script: { run: sh`script -qec 'tty; stty size; echo done' /dev/null`, replace: [[/pts\/\d+/g, 'pts/N']] },

    // Packages.
    'dpkg-list': sh`dpkg -l | awk '/^ii/ { print $2, $3 }' | grep -E '^(bash|dpkg|libc6|perl-base|zlib1g)'; dpkg -l | wc -l`,
    'dpkg-query': 'dpkg -S /bin/bash /usr/bin/perl; dpkg -L base-files | head -n 5; dpkg-query -W -f "\${Package} \${Status}\\n" bash; dpkg -s nosuchpackage',
    'dpkg-install': 'bash packages.sh; dpkg -i greeting.deb; greet; dpkg -l greeting | tail -n 1; dpkg -r greeting; ls /usr/bin/greet; dpkg --audit; echo $?',
    'apt-install': {
      run: sh`bash packages.sh >/dev/null; export DEBIAN_FRONTEND=noninteractive; apt-get install -y ./greeting.deb; greet; apt-get remove -y greeting; apt-cache policy bash | head -n 2`,
      replace: [[/\r/g, '\n'], [/\(Reading database ...\n?/g, ''], [/^.*%.*\n/gm, '']],
    },

    // In a terminal.
    interactive: {
      run: ['bash', '--norc', '--noprofile'],
      env: ['PS1=$ ', 'TERM=xterm'],
      typing: [
        { after: PROMPT, type: 'echo one two\n' },
        // Says when it gets the keys, and not the shell. A single process, because a shell that
        // waits in vfork for a stopped child can hang.
        { after: `\rone two\r\n${PROMPT}`, type: String.raw`perl -e '$| = 1; $SIG{CONT} = sub { print "back\n" }; print "started\n"; sleep while 1'` + '\n' },
        { after: 'started\r\n', type: '\x1a' },
        { after: PROMPT, type: 'jobs\n' },
        { after: PROMPT, type: 'fg\n' },
        { after: 'back\r\n', type: '\x03' },
        { after: PROMPT, type: 'echo $?\n' },
        { after: `130\r\n${PROMPT}`, type: '\x1b[A\x1b[A\x1b[A\x1b[A\x1b[A\n' },
        { after: `\rone two\r\n${PROMPT}`, type: 'cd /ho\tme\n' },
        { after: PROMPT, type: 'exit 7\n' },
      ],
    },

    // Times.
    loop: { benchmark: 'A bash loop with 200,000 rounds', run: 'for ((i = 0; i < 200000; i++)); do ((sum += i % 7)); done; echo $sum' },
    processes: { benchmark: '200 processes, one after the other', run: 'for i in {1..200}; do /bin/true; done; echo $i' },
    sort: { benchmark: 'Sorts 500,000 lines', run: 'seq 1 500000 | sed "s/^\\(.\\)\\(.*\\)/\\2\\1/" | sort | md5sum' },
    // The image leaves the documentation out.
    verify: { benchmark: 'Checks the MD5 sums of all packages', run: 'dpkg --verify | grep -v /usr/share/doc/ | sort | head; echo "${PIPESTATUS[0]}"' },
  }, { shell: 'bash' }),

  commands('ubuntu', {
    ps: { run: 'sleep 100 & ps -o user,args --no-headers -C sleep; ps aux | head -n 1; pgrep -c sleep; pkill sleep; wait $!; echo $?', shell: 'bash' },
    free: { run: sh`free -m | awk '/Mem/ { print ($2 > 100) ? "sane" : $0 }'; uptime -p | cut -d' ' -f1; vmstat | wc -l; top -b -n 1 | head -n 2 | tail -n 1 | cut -d: -f1` },
  }),
];
