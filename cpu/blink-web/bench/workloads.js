// The measurements. The same commands run natively (in Docker) and in the
// browser. This file is used by both sides.
//
// timer: 'self'    the program prints how many nanoseconds the work took
//        'process' from the start of the program until it has exited
// runs:  how often to run it natively and in the browser. The median counts.
// build: the variant of Blink to use, if the program needs a certain one

const loop = (body) => `import time
t = time.perf_counter_ns()
for i in range(1000000): ${body}
print('loop', time.perf_counter_ns() - t)`;

export const SETS = {
  compute: [
    { id: 'alu', title: 'Integer arithmetic', argv: ['/bench/compute', 'alu', '3000000'] },
    { id: 'sieve', title: 'Memory: prime sieve', argv: ['/bench/compute', 'sieve', '1000000'] },
    { id: 'fib', title: 'Function calls: Fibonacci', argv: ['/bench/compute', 'fib', '30'] },
    { id: 'mandel', title: 'Floating point: Mandelbrot', argv: ['/bench/compute', 'mandel', '150'] },
    { id: 'sort', title: 'Sorting and searching', argv: ['/bench/compute', 'sort', '20000'] },
  ].map((w) => ({ ...w, timer: 'self', programs: ['compute'], runs: { native: 21, browser: 5 } })),

  startup: [
    { id: 'busybox', title: 'BusyBox start-up (`busybox true`)', image: 'alpine', argv: ['/bin/busybox', 'true'], runs: { native: 51, browser: 15 } },
    { id: 'sh', title: 'Shell start-up (`sh -c :`)', image: 'alpine', argv: ['/bin/sh', '-c', ':'], runs: { native: 51, browser: 15 } },
    { id: 'python', title: 'Python start-up (`python3 -c pass`)', image: 'python', argv: ['/usr/local/bin/python3', '-c', 'pass'], env: { PYTHONDONTWRITEBYTECODE: '1' }, runs: { native: 21, browser: 5 } },
  ].map((w) => ({ ...w, timer: 'process' })),

  loop: [
    { id: 'pyloop', title: 'Python loop, 1,000,000 steps (`pass`)', argv: ['/usr/local/bin/python3', '-S', '-c', loop('pass')], runs: { native: 11, browser: 3 } },
  ].map((w) => ({ ...w, timer: 'self', image: 'python' })),

  // Uses the fork() experiment.
  fork: [
    { id: 'forkexec', title: 'A shell runs `/bin/true` 50 times', image: 'alpine', argv: ['/bin/sh', '-c', 'i=0; while [ $i -lt 50 ]; do /bin/true; i=$((i+1)); done'], runs: { native: 11, browser: 5 } },
  ].map((w) => ({ ...w, timer: 'process', build: 'fork' })),

  // The image has no compiled Python files. The first program in a new container
  // that imports a module compiles it.
  imports: [
    { id: 'imports', title: 'Python with 5 common imports, new container', env: { PYTHONDONTWRITEBYTECODE: '1' }, runs: { native: 7, browser: 1 } },
  ].map((w) => ({ ...w, timer: 'process', image: 'python', argv: ['/usr/local/bin/python3', '-c', 'import json, re, subprocess, argparse, urllib.request'] })),

  node: [
    { id: 'node', title: 'Node start-up (`node -e 1`)', argv: ['/usr/local/bin/node', '-e', '1'], runs: { native: 21, browser: 3 } },
    { id: 'nodeloop', title: 'Node loop, 1,000,000 steps, without its JIT', argv: ['/usr/local/bin/node', '--jitless', '-e', 'const t = process.hrtime.bigint(); let s = 0; for (let i = 0; i < 1000000; i++) s += i; console.log("loop", Number(process.hrtime.bigint() - t))'], timer: 'self', runs: { native: 11, browser: 3 } },
  ].map((w) => ({ timer: 'process', ...w, image: 'node', build: 'proxied' })),
};

export const median = (v) => {
  const s = [...v].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
