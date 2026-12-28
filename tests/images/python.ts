import { commands } from '../src/commands.ts';

export default [
  commands(['python', 'python-debian'], {
    // The interpreter alone.
    version: ['python3', '--version'],
    print: ['python3', '-c', 'print("hello")'],
    'exit-code': ['python3', '-c', 'raise SystemExit(3)'],
    exception: ['python3', '-c', 'import nosuchmodule'],
    'read-input': { run: ['python3', '-c', 'import sys; print(sum(map(int, sys.stdin)))'], input: '1\n2\n39\n' },
    'script-from-input': { run: ['python3', '-'], input: 'for i in range(3):\n    print(i)\n' },
    'json-and-text': 'python3 json-and-text.py',
    hashes: 'python3 hashes.py',

    // Files, time and memory.
    files: 'python3 files.py',
    'locale-and-time': 'python3 locale-and-time.py',
    memory: 'python3 memory.py',
    'c-library': 'python3 c-library.py',
    sqlite: 'python3 sqlite.py',
    crash: {
      run: 'python3 crash.py SIGSEGV; echo $?; python3 crash.py SIGABRT; echo $?',
      replace: [[/0x[0-9a-f]+/g, '0xN'], [/ \(core dumped\)/g, '']],
    },
    // Process 1 only gets signals from its own container if it has a handler for them.
    'crash-process-1': { run: 'python3 crash.py SIGSEGV', replace: [[/0x[0-9a-f]+/g, '0xN']] },

    // Threads and processes.
    threads: 'python3 threads.py',
    processes: 'python3 processes.py',
    signals: 'python3 signals.py',
    'multiprocessing-fork': 'python3 multiprocess.py fork',
    'multiprocessing-spawn': 'python3 multiprocess.py spawn',
    'multiprocessing-forkserver': 'python3 multiprocess.py forkserver',
    futures: 'python3 futures.py',

    // Connections.
    sockets: 'python3 sockets.py',
    async: 'python3 async.py',
    web: 'python3 web.py',
    tls: { run: 'python3 tls.py', files: ['tls-cert.pem', 'tls-key.pem'] },

    // Tools that come with Python.
    unittest: { run: 'python3 -m unittest -v test_calculator', files: ['calculator.py', 'test_calculator.py'], replace: [[/in [\d.]+s/, 'in Ns']] },
    doctest: 'python3 -m doctest -v calculator.py',
    compileall: {
      run: 'python3 -m compileall calculator.py; rm calculator.py; python3 __pycache__/calculator.*.pyc; ls __pycache__',
    },
    'json-tool': { run: ['python3', '-m', 'json.tool'], input: '{"b": [1, 2], "a": null}' },
    'pip-version': 'pip --version',
    'pip-list': 'pip list --disable-pip-version-check',
    'pip-install': {
      run: `
        python3 make_wheel.py
        pip install --no-index --disable-pip-version-check --root-user-action=ignore ./greeting-1.0-py3-none-any.whl
        greet; pip show greeting | grep Version; pip uninstall -y --root-user-action=ignore greeting; greet
      `,
    },
    venv: `
      python3 -m venv --without-pip env; . env/bin/activate; command -v python
      python -c 'import sys; print(sys.prefix, sys.prefix != sys.base_prefix)'
    `,
    'venv-pip': {
      run: `
        python3 make_wheel.py; python3 -m venv env; env/bin/pip --version
        env/bin/pip install --no-index --disable-pip-version-check ./greeting-1.0-py3-none-any.whl; env/bin/greet
      `,
    },

    // In a terminal.
    interactive: {
      run: ['python3', '-q'],
      env: ['TERM=dumb', 'PYTHON_BASIC_REPL=1'],
      typing: [
        { after: '>>> ', type: '6 * 7\n' },
        { after: '42\r\n>>> ', type: 'for i in range(2):\n' },
        { after: '... ', type: '    print(i)\n' },
        { after: '... ', type: '\n' },
        { after: '>>> ', type: 'exit()\n' },
      ],
    },
    curses: {
      run: `python3 -c '
import curses

def main(screen):
    screen.addstr(2, 5, "in the middle", curses.A_BOLD)
    screen.refresh()
    key = screen.getkey()
    screen.addstr(3, 5, f"{key} {curses.LINES} {curses.COLS}")
    screen.refresh()

curses.wrapper(main)
'`,
      env: ['TERM=xterm'],
      typing: [{ after: 'in the middle', type: 'q' }],
    },

    // Times.
    start: { benchmark: 'Starts Python 10 times', run: 'for i in 1 2 3 4 5 6 7 8 9 10; do python3 -c pass; done' },
    nbody: { benchmark: 'Planets: floating point in pure Python', run: 'python3 nbody.py' },
    objects: { benchmark: 'Calls, objects, dictionaries and strings', run: 'python3 objects.py' },
  }),
];
