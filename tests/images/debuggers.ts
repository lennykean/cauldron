import { commands } from '../src/commands.ts';

/** What is not the same in each run: addresses, and the numbers of processes and threads. */
const changing: [RegExp, string][] = [
  [/0x[0-9a-f]{4,}/g, '0xN'],
  [/\b(LWP|Process|process|pid|tid =|goroutine|Goroutine) \d+/g, '$1 N'],
  [/^ *\d+ ms +/gm, ''],
  [/("points") +/g, '$1 '],
  [/127\.0\.0\.1:\d+/g, '127.0.0.1:N'],
];

export default [
  commands('golang-debug', {
    exec: 'client launch-exec /usr/bin/server',
    debug: { run: 'cd /server; client launch-debug /server', limit: 300 },
    test: { run: 'cd /server; client launch-test /server', limit: 300 },
    // Like the server of a service. The client is not its parent.
    attach: '(client attach $$; wget -q -O /dev/null http://127.0.0.1:8080/stop 2>/dev/null) & exec server',
  }, { replace: changing, limit: 120 }),
  commands('debuggers', {
    strace: ['strace', '-e', 'trace=execve,write,getppid,exit_group', '-e', 'signal=none', 'echo', 'hello'],
    'strace-children': 'strace -f -o calls -e trace=exit_group -e signal=none sh -c "echo one | cat; ls /nothing; exit 3"; echo $?; sed "s/^[0-9]* *//" calls | sort',
    'strace-attach': 'points wait & sleep 0.1; timeout 1 strace -o calls -p $!; kill $!; grep -c "nanosleep.* = 0" calls | sed "s/[0-9][0-9]*/many/"',
    gdb: `gdb -q -batch -ex 'set disable-randomization off' -ex 'break add' -ex run -ex bt -ex 'print *p' -ex next -ex finish -ex 'info threads' -ex 'delete 1' -ex 'catch syscall writev' -ex continue -ex 'delete 2' -ex continue points`,
    'gdb-attach': `points wait & sleep 0.1; gdb -q -batch -p $! -ex 'print $pc != 0' -ex detach 2>&1 | grep -E '^.1|detached'; kill -0 $! && kill $!`,
    lldb: `lldb -b -O 'settings set target.disable-aslr false' -o 'breakpoint set -n add' -o run -o bt -o 'frame variable' -o next -o finish -o 'breakpoint disable 1' -o continue points`,
  }, { replace: changing, limit: 120 }),
];
