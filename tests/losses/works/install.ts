// `npm install` into a volume. If it was ended in the middle, the next one has to repair everything.
import { docker, follow, keep } from '../cauldron.ts';
import type { Finding, Work } from '../work.ts';

const PACKAGE = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { express: '4.21.2', vite: '7.1.0', react: '19.1.0' } });
const INSTALL = 'cd /app && npm install --no-audit --no-fund --loglevel=error';

export function install(): Work {
  let finished = -Infinity;
  let isDone = false;

  return {
    name: 'install',

    async prepare(cauldron) {
      await keep(cauldron, 'npm', ['-v', 'app:/app'], 'node:26.9-alpine', ['sleep', '1000000']);
      await docker(cauldron, ['exec', 'npm', 'sh', '-c', `echo '${PACKAGE}' > /app/package.json`]);
    },

    async work(cauldron, _random, note) {
      for (;;) {
        let last = '';
        const problem = await follow(cauldron, 'npm', ['sh', '-c', `rm -rf /app/node_modules && ${INSTALL} && echo done`], (line) => (last = line));
        if (last !== 'done') {
          if (/npm (error|ERR)/.test(problem)) throw new Error(problem);
          return;
        }
        isDone = true;
        finished = performance.now();
        note();
      }
    },

    async check(cauldron) {
      const found: Finding[] = [];
      await docker(cauldron, ['start', 'npm']);
      const run = (command: string) => docker(cauldron, ['exec', 'npm', 'sh', '-c', command]);
      try {
        await run(INSTALL);
        await run("cd /app && npm ls > /dev/null && node -e \"require('express'); import('vite').then(() => console.log('works'))\"");
      } catch (error) {
        found.push({ kind: 'stuck', wasSafe: false, text: `npm install after ${isDone ? 'one that was complete' : 'one that was ended'}: ${(error as Error).message}` });
        await run('rm -rf /app/node_modules /app/package-lock.json');
      }
      isDone = false;
      void finished;
      return found;
    },
  };
}
