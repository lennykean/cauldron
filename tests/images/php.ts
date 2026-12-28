import { commands, sh } from '../src/commands.ts';

export default [
  commands('php', {
    version: ['php', '--version'],
    print: ['php', '-r', 'echo "hello\n";'],
    modules: ['php', '-m'],
    error: ['php', '-r', 'throw new RuntimeException("nobody catches this");'],
    'syntax-check': { run: 'echo "<?php echo 1 +;" >x.php; php -l x.php; echo $?' },
    basics: 'php basics.php',
    server: {
      run: sh`
        echo static >static.txt; php -S 127.0.0.1:8080 router.php 2>/dev/null & until curl -s -o /dev/null http://127.0.0.1:8080/; do sleep 0.05; done
        curl -si 'http://127.0.0.1:8080/path?a=1' | grep -E 'HTTP|X-Test|GET'; curl -s -d 'b=2&c[]=3' http://127.0.0.1:8080/post; curl -s http://127.0.0.1:8080/static.txt
        for i in 1 2; do curl -s -c jar -b jar http://127.0.0.1:8080/; done; kill $!; wait $!; echo $?
      `,
    },
    'web-application': 'sh notes.sh',
    fork: { run: ['php', '-r', 'echo extension_loaded("pcntl") ? "pcntl\n" : "no pcntl\n"; echo getmypid() > 0 ? posix_uname()["sysname"] : "", "\n";'] },
    jit: 'php -d opcache.enable_cli=1 -d opcache.jit=tracing -d opcache.jit_buffer_size=16M compute.php',
    interactive: { run: ['php', '-a'], input: 'echo 6 * 7, "\\n";\n$x = 3; echo $x, "\\n";\n' },
    start: { benchmark: 'Starts PHP 10 times', run: 'for i in 1 2 3 4 5 6 7 8 9 10; do php -r 0\\;; done' },
    compute: { benchmark: 'Loops, functions, arrays and strings', run: 'php compute.php' },
  }),
];
