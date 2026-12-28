import { commands } from '../src/commands.ts';

const color = { env: ['NO_COLOR=1', 'TERM=dumb'] };

export default [
  commands(['node', 'node-debian'], {
    // Node alone.
    version: ['node', '--version'],
    versions: ['node', '-p', 'JSON.stringify(process.versions, null, 1)'],
    print: ['node', '-e', 'console.log("hello")'],
    'print-jitless': ['node', '--jitless', '-e', 'console.log("hello")'],
    'script-from-input': { run: ['node'], input: 'console.log(1 + 1)' },
    exception: { run: ['node', '-e', 'throw new TypeError("nobody catches this")'], replace: [[/Node\.js v.*/, 'Node.js']] },
    entrypoint: { run: ['-p', '6 * 7'], entrypoint: true },
    process: { run: 'node process.js a "b c"; echo $?', env: ['GREETING=hi'] },
    events: 'node events.js',
    files: 'node files.js',
    watch: 'node watch.js',
    modules: { run: 'node modules/main.mjs', files: ['modules'] },
    typescript: 'node types.ts',

    // Compilers and memory.
    jit: { benchmark: 'JavaScript that gets compiled', run: 'node jit.js' },
    wasm: 'node wasm.js',
    heap: 'node --expose-gc --max-old-space-size=600 heap.js',

    // Threads and processes.
    workers: 'node workers.js',
    processes: 'node processes.js',
    signals: 'node signals.js',
    cluster: 'node cluster.js',

    // Connections.
    sockets: 'node sockets.js',
    web: 'node web.js',
    crypto: { run: 'node crypto.js', files: ['tls-cert.pem', 'tls-key.pem'] },
    sqlite: { run: 'node sqlite.js', replace: [[/\(node:\d+\)/, '(node:N)']] },

    // Tools that come with Node.
    test: { run: 'node --test --test-reporter=spec', files: ['sum.test.js'], replace: [[/\(?[\d.]+ms\)?|(?<=duration_ms )[\d.]+/g, 'N ms']] },
    'npm-version': 'npm --version; npx --version; corepack --version; yarn --version',
    'npm-run': 'cd project; npm run env; npm run fail; echo $?',
    'npm-install': {
      run: `
        cd project; npm install --offline --no-audit --no-fund; ls -l node_modules | grep -c greeting
        npm start -- --flag; npx --offline greet; npm ls; npm pack ./greeting --silent
      `,
      replace: [[/ in \d+m?s/, ' in N ms']],
    },

    // In a terminal.
    interactive: {
      run: ['node'],
      env: ['TERM=dumb', 'NODE_REPL_HISTORY='],
      typing: [
        { after: '> ', type: '6 * 7\n' },
        { after: '42\r\n', type: 'const x = [1, 2]\n' },
        { after: 'undefined\r\n', type: 'x.map((n) => n * 2)\n' },
        { after: ']\r\n', type: '.exit\n' },
      ],
      replace: [[/Node\.js v\S+/, 'Node.js']],
    },

    // Times.
    start: { benchmark: 'Starts Node 5 times', run: 'for i in 1 2 3 4 5; do node -e 0; done' },
    'http-speed': { benchmark: '3000 web requests, 10 at a time', run: 'node http-speed.js' },
    'npm-start': { benchmark: 'Starts npm', run: 'npm --version' },
  }, color),
];
