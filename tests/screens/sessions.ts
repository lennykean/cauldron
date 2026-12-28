// What people do in terminals.
import type { Session, Step } from './session.ts';

const typed = (...texts: string[]): Step[] => texts.map((type) => ({ type }));

const LEFT = '\x1b[D';
const RIGHT = '\x1b[C';
const UP = '\x1b[A';
const DOWN = '\x1b[B';
const PAGE_DOWN = '\x1b[6~';
const HOME = '\x1b[H';
const F3 = '\x1bOR';
const F9 = '\x1b[20~';
const F10 = '\x1b[21~';
const TAB = '\t';
const ESCAPE = '\x1b';
const BACKSPACE = '\x7f';
const alt = (letter: string): string => ESCAPE + letter;
const ctrl = (letter: string): string => String.fromCharCode(letter.toUpperCase().charCodeAt(0) & 31);

/** Every digit in a number counts, but not which one. */
const NUMBERS: [RegExp, string][] = [[/\d/g, '0']];

/** A file with 200 lines, and one line that is too long for the screen. */
const LONG_FILE = 'i=1; while [ $i -le 200 ]; do echo "line $i of the file"; i=$((i + 1)); done >/tmp/long; printf "%0100d end\\n" 5 >>/tmp/long; clear\r';

/** Somebody runs a server in a shell, and ends it. The shell only goes on with `echo` if the server has ended by itself. */
const stopped = (image: string, server: string): Session =>
  ({ image, steps: typed(`${server} >/dev/null 2>&1; echo "it has returned $?"\r`, ctrl('c'), 'echo $?\r') });

/** Starts a server, and a client as soon as the server answers. The server has its own session, so that Ctrl-C is only for the client. */
const withServer = (server: string, isReady: string, client: string): string[] =>
  ['sh', '-c', `setsid ${server} >/dev/null 2>&1 & until ${isReady} >/dev/null 2>&1; do sleep 0.1; done; exec ${client}`];

export const sessions: Record<string, Session> = {
  // --- Shells ---------------------------------------------------------------------------------
  'shell-alpine': {
    image: 'alpine',
    run: ['sh'],
    steps: typed(
      'pwd\r', 'cd /usr/bi', TAB, '\r', 'tty; stty size\r', 'ls --color=always -d /etc /bin/sh /bin/busybox\r',
      `echo helo${LEFT}l\r`, `${UP}\r`, ctrl('c'), `half a line${ctrl('u')}echo done\r`, `exit 3\r`,
    ),
  },
  'jobs-alpine': {
    image: 'alpine',
    run: ['sh'],
    steps: typed(
      'sleep 1000\r', ctrl('z'), 'jobs\r', 'bg\r', 'jobs\r', 'fg\r', ctrl('c'), 'echo $?\r', 'cat\r', 'twice\r', `more${ctrl('d')}`,
      ctrl('d'), '\r', 'cat\r', ctrl('\\'), 'sh -c "kill -STOP $$; echo went on"\r', 'fg\r', 'kill -9 $$\r', 'exit\r',
    ),
    // Our kernel writes no core files, and says so.
    hide: [[/ \(core dumped\)$/, '']],
  },
  'shell-debian': {
    image: 'debian',
    run: ['bash'],
    steps: typed(
      'cd /usr/sh', TAB, `${TAB}${TAB}`, ctrl('c'), `ls /etc/ho${TAB}${TAB}`, 's\r', `echo one two three${ctrl('w')}four${ctrl('a')}${alt('f')} -e\r`,
      `${ctrl('r')}one`, '\r', `echo ${'long '.repeat(20)}`, `${ctrl('a')}${ctrl('k')}${ctrl('y')}\r`, 'for i in 1 2; do\r', 'echo $i\r', 'done\r', 'false || echo "exit code $?"\r',
      'echo $COLUMNS $LINES $TERM $0\r', "read -s -p 'Password: ' secret\r", 'hidden\r', 'echo "$secret"\r', 'sleep 1000 & jobs\r', '%1\r', ctrl('z'), 'kill %1; sleep 0.5\r', ctrl('d'),
    ),
    // Linux shows ^Z after it has woken the shell, and bash may have turned that off by then. Which job
    // is the current one depends on what bash hears first.
    hide: [[/^\[1\] \d+/, '[1] N'], [/^\^Z$/, ''], [/^\[1\]-/, '[1]+']],
  },
  'dash-debian': { image: 'debian', run: ['dash'], steps: typed('echo a b\r', 'cat\r', `x${BACKSPACE}y${ctrl('w')}z\r`, ctrl('c'), 'exit\r') },
  'zsh': {
    image: 'shells',
    run: ['zsh', '-f'],
    env: ['PS1=%~ %# '],
    steps: typed(
      'autoload -U compinit; compinit -u; clear\r', 'cd /usr/sh', TAB, '\r', 'ls /etc/ho', TAB, TAB, ctrl('c'), `echo one two${ctrl('w')}three\r`, `${ctrl('r')}one`, '\r', "printf 'no end of line'\r",
      'sleep 1000\r', ctrl('z'), 'fg\r', ctrl('c'), 'for i in 1 2; do\r', 'echo $i; done\r', 'vared -c x\r', 'text\r', "print -P '%F{green}ok%f' $x\r", 'exit 4\r',
    ),
  },
  'fish': {
    image: 'shells',
    run: ['fish'],
    steps: typed(
      'clear\r', 'echo hello\r', 'echo h', RIGHT, '\r', 'cd /usr/sh', TAB, '\r', 'nothing\r', 'sleep 1000\r', ctrl('z'), 'fg\r', ctrl('c'), 'for i in 1 2\r', 'echo $i\r', 'end\r', ctrl('r'), ESCAPE, 'exit 4\r',
    ),
  },
  'colors': {
    image: 'debian',
    run: ['bash'],
    steps: typed(
      'clear; ls --color -d /etc /bin /usr/bin/env /tmp /etc/passwd\r', 'clear; for i in 1 3 4 7 9 31 42 94 103; do printf "\\e[${i}m $i \\e[0m"; done; echo\r',
      'clear; for i in 16 100 200 255; do printf "\\e[38;5;${i}m $i \\e[48;5;${i}m $i \\e[0m"; done; printf "\\e[38;2;1;2;3mtrue\\e[0m\\n"\r',
      'clear; grep --color=always -n root /etc/passwd\r', 'clear; printf "ä€😀 wide: 漢字\\n"\r', `echo 漢字${BACKSPACE}x ä${BACKSPACE}${BACKSPACE}\r`, "printf '\\e]0;a title\\a'\r",
    ),
  },
  'resize': {
    image: 'debian',
    run: ['bash'],
    steps: [
      { type: "trap 'echo resized' WINCH; stty size\r" }, { resize: { width: 100, height: 30 } }, { type: 'stty size; echo $COLUMNS $LINES\r' },
      { type: `echo ${'0123456789'.repeat(9)}` }, { resize: { width: 50, height: 20 } }, { type: '\r' }, { resize: { width: 80, height: 24 } }, { type: 'stty size\r' },
    ],
  },
  'exec': {
    image: 'alpine',
    run: ['sleep', '1000'],
    steps: [
      { exec: ['sh'] }, { type: 'tty; stty size; ps\r' }, { resize: { width: 120, height: 40 } }, { type: 'stty size\r' }, { type: `cat${'\r'}` }, { type: ctrl('c') }, { type: 'exit 5\r', ends: true },
      { exec: ['sh', '-c', 'tty; sleep 1000'], until: '/dev/pts' }, { type: ctrl('c'), ends: true },
    ],
    hide: [[/^ +\d+ root +\d+:\d\d/, ' N root TIME'], [/pts\/\d/, 'pts/N']],
  },
  'read-keys': {
    image: 'alpine',
    run: ['sh'],
    steps: typed(
      'stty -a\r', 'clear; stty raw -echo; dd bs=1 count=3 2>/dev/null | od -c; stty sane\r', `${ctrl('c')}${ctrl('d')}\r`, 'stty -echo\r', 'echo invisible\r', 'stty echo; reset\r',
      'read -n 1 key; echo "<$key>"\r', 'q', 'timeout 1 cat; echo $?\r',
    ),
  },
  'su-and-login': { image: 'debian', run: ['bash'], steps: typed('su nobody -s /bin/bash\r', 'cd; whoami; tty; echo $SHLVL\r', 'echo x > /dev/tty\r', 'exit\r', 'su - daemon -s /bin/sh -c "id; tty"\r') },

  // --- Editors --------------------------------------------------------------------------------
  'vi-alpine': {
    image: 'alpine',
    run: ['vi', '/tmp/new'],
    steps: typed('ihello', ' vi\rsecond line', ESCAPE, 'kx', 'yyp', '/second\r', 'dd', 'u', ':%s/hello/bye/g\r', ':set number\r', ':w\r', ':q\r'),
  },
  'vim': {
    image: 'tools',
    steps: [
      ...typed(LONG_FILE, 'vim /tmp/long\r', 'G', 'gg', '/line 50\r', 'n', ':set number\r', 'V3jd', 'u', 'obetween', ESCAPE, `v${DOWN}${DOWN}`, ESCAPE, ':split\r', `${ctrl('w')}j`),
      { resize: { width: 100, height: 40 } }, { resize: { width: 60, height: 15 } }, ...typed(':q\r', ':!echo outside\r', '\r', ctrl('z'), 'jobs\r', 'fg\r', ':q!\r'),
    ],
    hide: [[/\d+ seconds? ago/, 'TIME']],
  },
  'vim-syntax': {
    image: 'tools',
    steps: typed("printf 'int main(void) {\\n    return 0; /* done */\\n}\\n' >/tmp/a.c; vim -c 'syntax on' /tmp/a.c\r", 'ggVG=', ':set list\r', 'ifor (;;) {}', ESCAPE, ':help\r', ':qa!\r'),
  },
  'nano': {
    image: 'tools',
    steps: [
      ...typed('nano /tmp/note\r', 'first line\rsecond line', UP, ctrl('k'), `${ctrl('u')}${ctrl('u')}`, ctrl('w'), 'second\r', ctrl('g'), ctrl('x')),
      { resize: { width: 60, height: 16 } }, ...typed(ctrl('o'), '\r', ctrl('x'), 'cat /tmp/note\r'),
    ],
  },

  // --- Pagers ---------------------------------------------------------------------------------
  'less': {
    image: 'tools',
    steps: [
      ...typed(LONG_FILE, 'less /tmp/long\r', ' ', 'b', DOWN, PAGE_DOWN, '/line 7\r', 'n', 'N', '100g', 'G', '-N\r', '-S\r', 'g'),
      { resize: { width: 50, height: 12 } }, { resize: { width: 80, height: 24 } }, ...typed('&line 1\r', 'h', 'q', 'q'),
      ...typed('ls -l /bin | less\r', 'G', 'q'),
    ],
    hide: [[/ (\w{3} +\d+ +[\d:]+) /, ' DATE '], [/\d+(?= DATE)/, 'N']],
  },
  'less-alpine': { image: 'alpine', run: ['sh'], steps: typed(LONG_FILE, 'less /tmp/long\r', ' ', '/line 70\r', 'G', 'q', 'more /tmp/long\r', ' ', 'q', 'exit\r') },

  // --- What runs ------------------------------------------------------------------------------
  'top-alpine': {
    image: 'alpine',
    run: ['sh'],
    steps: [{ type: 'top -d 100\r', until: 'COMMAND' }, { type: 'q' }],
    hide: [
      [/(?<=^(Mem|CPU|Load).*)[ \d.]+(?=[K%\/ ]|$)/g, ' N'], [/(?<=\d+ +\d+ root .*)[RS] +[\d.]+m? +\d+% +\d+ +\d+%/, 'STAT'],
      [/^ +\d+ +(?=\d+ root)/, 'PID '], [/\s+$/, ''],
    ],
    unordered: /PID/,
  },
  'top': {
    image: 'tools',
    steps: [{ type: 'top -d 100\r', until: 'COMMAND' }, { type: 'c', until: 'top -d' }, { type: 'q' }],
    hide: [[/^top - .*/, 'top'], [/(?<=^(Tasks|%Cpu|MiB).*)[ \d.]+(?= )/g, ' N'], [/^ +\d+ (\w+) .*\d:\d\d\.\d\d /, 'PID $1 ']],
    plain: /\d:\d\d\.\d\d/,
    unordered: /PID USER/,
  },
  'htop': {
    image: 'tools',
    // Without its own settings, it has a meter for each processor.
    steps: [{ type: 'mkdir -p ~/.config/htop; printf "config_reader_min_version=3\\nheader_layout=two_50_50\\ncolumn_meters_0=Memory Swap\\ncolumn_meter_modes_0=1 1\\ncolumn_meters_1=Tasks LoadAverage Uptime\\ncolumn_meter_modes_1=2 2 2\\n" >~/.config/htop/htoprc; clear\r' }, { type: 'htop -d 1000\r', until: 'F10Quit' }, { type: '\x1bOP', until: 'htop 3' }, { type: 'q' }, { type: 'q' }],
    hide: [[/^.*(\[|Tasks|Load average|Uptime).*$/, 'meters'], [/^ +\d+ (\w+) .*\d:\d\d\.\d\d /, 'PID $1 ']],
    plain: /\[|Tasks|Load average|Uptime|\d:\d\d\.\d\d/,
    unordered: /PID.*USER/,
  },
  'ps': {
    image: 'tools',
    steps: typed('sleep 1000 &\r', 'clear; ps\r', 'ps -ef\r', 'ps aux\r', 'ps -eo pid,ppid,pgid,sid,tty,tpgid,stat,args\r', 'pstree\r'),
    hide: [
      [/\d\d:\d\d(:\d\d)?/g, 'TIME'], [/\d+:\d\d/g, 'TIME'], [/^root +\d+ +[\d.]+ +[\d.]+ +\d+ +\d+/, 'root N'], [/^root +\d+ +\d+ +\d+ /, 'root N '],
      [/^( +\d+){3,5}/, ' N'], [/^ +\d+ /, ' N '], [/(pts\/0) +\d+ /, '$1 N '], [/^\[1\] \d+/, '[1] N'],
    ],
  },
  'watch': { image: 'tools', steps: [{ type: 'watch -n 100 -t "echo watched; stty size"\r', until: 'watched' }, { type: ctrl('c') }] },

  // --- Terminals in terminals ------------------------------------------------------------------
  'tmux': {
    image: 'tools',
    steps: [
      // By default, tmux names a window after what runs in it at some moment.
      { type: 'echo "set -g automatic-rename off" >~/.tmux.conf; tmux new -s work\r', until: '[work]' }, { type: 'PS1="$ "; clear; tty\r', until: '/dev/pts/1' }, { type: `${ctrl('b')}%`, until: '│' }, { type: 'PS1="$ "; clear; stty size\r', until: '23 39' },
      { type: `${ctrl('b')}"` }, { type: 'PS1="$ "; clear; echo third\r' }, { type: `${ctrl('b')}${UP}` }, { type: 'echo up again\r' }, { resize: { width: 100, height: 30 } }, { resize: { width: 80, height: 24 } },
      { type: `${ctrl('b')}z` }, { type: `${ctrl('b')}z` }, { type: `${ctrl('b')}c` }, { type: `${ctrl('b')}w`, until: 'work: 2 windows' }, { type: 'q' }, { type: `${ctrl('b')}d`, until: 'detached' },
      { type: 'clear; tmux ls | cut -c 1-15\r' }, { type: 'tmux attach\r', until: '[work]' }, { type: `${ctrl('b')}:kill-server\r`, until: 'exited' },
    ],
    hide: [[/"test" \d\d:\d\d \d\d-\w+-\d\d/, '"test" TIME'], [/^(.*)\(\d+:\d+\)/, '$1(TIME)'], [/created .*/, 'created']],
  },
  'screen': {
    image: 'shells',
    steps: [
      { type: 'screen\r', until: 'Press Space' }, { type: ' ' }, { type: 'PS1="$ "; clear; tty; stty size\r' }, { type: `${ctrl('a')}c` }, { type: `${ctrl('a')}"`, until: 'Num' }, { type: '\r' }, { type: `${ctrl('a')}S` },
      { resize: { width: 100, height: 30 } }, { type: `${ctrl('a')}Q` }, { type: `${ctrl('a')}d`, until: 'detached' }, { type: 'clear; screen -r\r' }, { type: 'exit\r' }, { type: 'exit\r', until: 'terminating' },
    ],
    hide: [[/\d+\.pts-0\.test/, 'N.pts-0.test'], [/^GNU Screen.*|^Copyright.*/, '']],
  },
  'script': { image: 'tools', steps: typed('script -q /tmp/log\r', 'PS1="> "; tty; stty size\r', `echo typed${ctrl('u')}echo again\r`, ctrl('d'), 'grep -c again /tmp/log\r') },
  'ssh': {
    image: 'tools',
    steps: [
      { type: 'ssh-keygen -A >/dev/null; mkdir -m 700 ~/.ssh; ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519; cp ~/.ssh/*.pub ~/.ssh/authorized_keys; sed -i "s/^root:[^:]*/root:*/" /etc/shadow; $(which sshd); clear\r' },
      { type: 'ssh -o StrictHostKeyChecking=no localhost\r', until: '~#' }, { type: 'PS1="> "; clear; tty; stty size; echo $TERM\r' }, { resize: { width: 90, height: 20 } }, { type: 'stty size\r' }, { type: 'cat\r' }, { type: ctrl('c') }, { type: 'exit\r', until: 'closed' },
    ],
  },

  // --- Programs with windows --------------------------------------------------------------------
  'mc': {
    image: 'shells',
    steps: [
      { type: 'cd /usr; mc\r', until: '10Quit' }, ...typed(DOWN, '\r', TAB, 'cd /etc/apk\r', DOWN, F3, F10, ctrl('o'), 'echo in the shell\r', ctrl('o')), { resize: { width: 100, height: 30 } }, ...typed(F9, ESCAPE + ESCAPE, F10, 'pwd\r'),
    ],
    hide: [[/^Hint: .*/, 'Hint'], [/\w{3} [ \d]\d +[\d:]+/g, 'DATE'], [/\d+[KMG]? \/ \d+[KMG]? \(\d+%\)/g, 'FREE']],
  },
  'fzf': {
    image: 'shells',
    steps: [
      { type: 'seq 1 200 | fzf\r', until: '200/200' }, { type: '5' }, { type: UP }, { type: '\r' }, { type: 'printf "a\\nb\\nc\\n" | fzf --height=5 --reverse --multi\r', until: '3/3' }, { type: TAB }, { type: DOWN }, { type: '\r' },
      { type: 'seq 10 | fzf\r', until: '10/10' }, { type: ESCAPE }, { type: 'echo $?\r' },
    ],
  },
  'ncdu': {
    image: 'shells',
    steps: [{ type: 'ncdu /usr/share\r', until: 'Total disk usage' }, ...typed(DOWN, '\r', 'i', 'i', 'n', '?', 'q', 'q')],
    hide: [[/^([ .]*)[\d.]+ [KM]iB \[[# ]*\]/, '$1SIZE'], [/[\d.]+ [KM]iB/g, 'SIZE'], [/\d+ KiB/g, 'SIZE'], [/^ncdu [\d.]+/, 'ncdu']],
  },

  // --- Servers, and clients that talk to them ---------------------------------------------------
  'stop-nginx': stopped('nginx', 'nginx -g "daemon off;"'),
  // Without these names, both ask a name server first, and Docker's containers without a network wait for that.
  'stop-httpd': stopped('httpd', 'httpd-foreground -c "ServerName localhost"'),
  'stop-caddy': stopped('caddy', 'caddy run --config /etc/caddy/Caddyfile'),
  'stop-redis': stopped('redis', 'redis-server'),
  'stop-postgres': stopped('postgres-ready', 'gosu postgres postgres'),
  'stop-node': stopped('node', 'node -e "require(\'http\').createServer(() => {}).listen(80)"'),
  'stop-python': stopped('python', 'python3 -m http.server --bind 127.0.0.1'),
  'stop-php': stopped('php', 'php -S 0.0.0.0:80'),
  'redis-cli': {
    image: 'redis',
    run: withServer('redis-server --save ""', 'redis-cli ping', 'redis-cli'),
    steps: [{ until: '6379>' }, ...typed('SET name Cauldron\r', 'get name\r', 'INC', TAB, ' visits\r', 'lpush', ' list a b\r', 'lrange list 0 -1\r', `${UP}\r`, 'get list\r', `${ctrl('r')}SET`, ctrl('c'), 'subscribe news\r', ctrl('c'), 'quit\r')],
  },
  'psql': {
    image: 'postgres-ready',
    run: withServer('gosu postgres postgres', 'pg_isready', 'psql -U postgres'),
    steps: [{ until: '=#' }, ...typed(
      'SELECT 1 + 1 AS sum;\r', 'CREATE TABLE lines AS SELECT n, \'line \' || n AS text FROM generate_series(1, 100) n;\r', '\\d\r', 'SELECT * FROM li', TAB, ';\r', ' ', 'q',
      'SELECT count(*)\r', 'FROM lines;\r', `${UP}\r`, 'SELECT nothing;\r', 'SELECT pg_sleep(1000);\r', ctrl('c'), 'BEGIN;\r', '\\q\r',
    )],
    hide: [[/^psql \(.*/, 'psql']],
  },
  'mariadb-client': {
    image: 'mariadb-ready',
    run: withServer('gosu mysql mariadbd --datadir=/data', 'mariadb-admin ping', 'mariadb'),
    steps: [{ until: 'MariaDB [' }, ...typed(
      'SELECT 1 + 1 AS sum;\r', 'SHOW DATABASES;\r', 'CREATE DATABASE shop;\r', 'USE shop\r', 'CREATE TABLE t (n INT);\r', 'SELECT *\r', 'FROM t;\r', `${UP}\r`, 'SELECT nothing;\r', 'SELECT SLEEP(1000);\r', ctrl('c'), 'exit\r',
    )],
    hide: [[/^Your MariaDB connection id is \d+/, 'Your ID'], [/^Server version: .*/, 'Server version'], [/\d+\.\d+ sec/, 'N sec']],
  },

  // --- Languages ------------------------------------------------------------------------------
  'python': {
    image: 'python',
    run: ['python3'],
    steps: typed('1 + 1\r', 'def f(x):\rreturn x * 2\r\r', 'f(21)\r', `${UP}${UP}`, `\r\r`, `import o${TAB}`, 's\r', 'os.getp', TAB, ctrl('c'), 'print("ä€", end="")\r', '1 / 0\r', 'input("name? ")\r', 'me\r').concat({ type: 'while True: pass\r\r', isBusy: true }, typed(ctrl('c'), 'exit()\r')),
    hide: [[/^Python .*/, 'Python'], [/^\[GCC .*/, '[GCC']],
  },
  'node': {
    image: 'node',
    run: ['node'],
    steps: typed('1 + 1\r', '[1, 2, 3].ma', TAB, '((x) => x * 2)\r', 'function f() {\r', 'return "text"\r', '}\r', 'f()\r', UP, '\r', 'process.stdout.columns\r', 'await Promise.resolve({ a: [1, { b: 2 }] })\r', 'throw new Error("x")\r', ctrl('c'), ctrl('c')),
    hide: [[/^Welcome to Node.js .*/, 'Welcome']],
  },
  'ruby': { image: 'ruby', run: ['irb', '--noautocomplete', '--regexp-completor'], steps: typed('1 + 1\r', 'def f(x)\r', 'x * 2\r', 'end\r', 'f 21\r', `${UP}\r`, '"text".upc', TAB, '\r', 'exit\r'), hide: [[/ruby\/\d.*/, 'ruby']] },
  'php': { image: 'php', run: ['php', '-a'], steps: typed('echo 1 + 1;\r', 'function f($x) {\r', 'return $x * 2; }\r', 'echo f(21), "\\n";\r', `${UP}\r`, 'exit\r') },
  'perl': { image: 'perl', run: ['perl', '-de', '1'], steps: typed('p 1 + 1\r', 'x [1, {a => 2}]\r', 'q\r'), hide: [[/version [\d.]+/, 'version'], [/\(0x[0-9a-f]+\)/, '(ADDRESS)']] },
  'lua': { image: 'tools', run: ['lua5.4'], steps: typed('= 1 + 1\r', 'for i = 1, 3 do\r', 'io.write(i, " ") end\r', ctrl('c')), hide: [[/^Lua .*/, 'Lua']] },
  'sqlite': { image: 'tools', run: ['sqlite3'], steps: typed('.mode box\r', 'CREATE TABLE t (n, name);\r', "INSERT INTO t VALUES (1, 'a'), (2, 'b');\r", 'SELECT *\r', 'FROM t;\r', '.quit\r'), hide: [[/^SQLite version .*/, 'SQLite']] },
  'git': {
    image: 'git',
    run: ['sh'],
    // This pager shows something else if it is faster than git.
    env: ['PS1=$ ', 'GIT_AUTHOR_DATE=2026-01-01T00:00:00Z', 'GIT_COMMITTER_DATE=2026-01-01T00:00:00Z', 'GIT_PAGER=sleep 0.5; less'],
    steps: typed(
      'cd /tmp; git init -q -b main r; cd r; git config user.name A; git config user.email a@b; for i in $(seq 40); do echo $i >>f; git add f; git commit -qm "change $i"; done; clear\r',
      'git log --oneline\r', ' ', 'q', "sed -i 's/^20$/twenty/' f; clear; git diff\r", 'git add -p\r', 'y\r', 'git commit\r', 'iedited', ESCAPE, ':wq\r', 'clear; git log -1 --stat\r',
    ),
  },
  'npm-init': { image: 'node', run: ['sh'], env: ['PS1=$ '], steps: [{ type: 'mkdir /tmp/pkg; cd /tmp/pkg; clear; npm init\r', until: 'package name' }, ...typed('\r', '2.0.0\r', 'something\r', '\r', '\r', '\r', '\r', '\r', '\r', '\r')] },
};
