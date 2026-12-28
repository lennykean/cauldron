// Shows which kinds of programs our loader vs Binaryen Asyncify accept.
//   node scripts/asyncify-limits.mjs
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { asyncify, changeProgram, read, root } from './lib/loader.mjs';

const FORK = 'wosix_1.fork';
const PROGRAMS = {
  'setjmp, older exceptions': { file: 'lua_sjlj_old.wasm', mode: 'save=fork', imports: [FORK] },
  'setjmp, newer exceptions': { file: 'lua_sjlj_new.wasm', mode: 'save=fork', imports: [FORK] },
  'C++ older exceptions': { file: 'demo_exceptions_old.wasm', mode: 'save=anywhere', imports: ['cauldron.checkin'] },
  'C++ newer exceptions': { file: 'demo_exceptions_new.wasm', mode: 'save=anywhere', imports: ['cauldron.checkin'] },
  'tail calls (fork)': { file: 'demo_tail_fork.wasm', mode: 'save=fork', imports: [FORK] },
  'tail calls (anywhere)': { file: 'demo_tail_calls.wasm', mode: 'save=anywhere', imports: ['cauldron.checkin'] },
};

const name = process.argv[2];
if (name) {
  const { file, mode, imports } = PROGRAMS[name];
  const bytes = read('build', 'programs', file);
  const own = changeProgram(bytes, `${mode},validate=on`);
  await WebAssembly.compile(own.wasm);
  if (own.report.stack.refused) throw new Error(`refused: ${own.report.stack.refused}`);
  console.log('own-loader');

  // Binaryen ends the process when it finds something it does not support.
  const prep = changeProgram(bytes, `${mode},names=index,saver=asyncify`);
  const result = await asyncify(prep.wasm, { imports, functions: prep.report.asyncify, wholeModule: false });
  await WebAssembly.compile(result);
  console.log('asyncify');
} else {
  for (const program of Object.keys(PROGRAMS)) {
    const { stdout, stderr } = spawnSync(process.execPath,
      [join(root, 'scripts', 'asyncify-limits.mjs'), program], { encoding: 'utf8' });
    const reason = `${stdout}${stderr}`.match(/unexpected expr type|tail calls not yet supported[^\n]*|Fatal[^\n]*|CompileError[^\n]*/)?.[0];
    console.log(`${program.padEnd(26)} our loader ${stdout.includes('own-loader') ? 'yes' : 'NO '}   `
      + `Asyncify ${stdout.includes('asyncify') ? 'yes' : `NO${reason ? ` (${reason})` : ''}`}`);
  }
}
