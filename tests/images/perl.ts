import { commands } from '../src/commands.ts';

export default [
  commands('perl', {
    version: ['perl', '-e', 'printf "%vd %s\n", $^V, $^O'],
    print: ['perl', '-E', 'say "hello"'],
    'one-liner': { run: ['perl', '-lane', 'print $F[1] * 2 if /^a/'], input: 'a 1\nb 2\na 3\n' },
    error: ['perl', '-e', 'die { x => 1 } if 0; die "with a reason\n"'],
    modules: 'perl perl.pl',
    prove: `mkdir t; echo 'use Test::More tests => 2; ok 1, "one"; is_deeply [1, {a => 2}], [1, {a => 2}], "two";' >t/a.t; prove -v t 2>&1 | grep -v 'wallclock'`,
    cpanm: 'cpanm --version | head -n 1 | cut -d" " -f1-2',
    start: { benchmark: 'Starts Perl 20 times', run: 'for i in 1 2 3 4 5 6 7 8 9 10; do perl -e 0; perl -e 0; done' },
    compute: { benchmark: 'Hashes, strings and regular expressions', run: 'perl compute.pl' },
  }),
];
