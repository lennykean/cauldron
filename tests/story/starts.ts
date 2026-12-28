// Node is started again and again. How often does it end by a signal, and what does it say then?
//
// While a feature of a dev container was installed, a Node process was aborted twice, each time after ten starts or so.
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=3500 --time=560 node tests/story/starts.ts [--rounds 60] [--loops 1] [--seconds 440]
import { parseArgs } from 'node:util';
import { openPage, sleep } from '../../editor/tests/harness.mjs';
import { begin, engineOf, start } from './containers.ts';
import { memoryOf, partsOf } from './standstill.ts';

const { values: options } = parseArgs({ options: { rounds: { type: 'string', default: '60' }, seconds: { type: 'string', default: '440' }, loops: { type: 'string', default: '1' }, image: { type: 'string', default: 'node:22-bookworm-slim' } } });
/** `corepack --version` and `npm --version` read many files, and `node --version` ends before it has a heap. */
const COMMANDS = ['node --version', 'node -e 0', 'npm --version', 'corepack --version'];
/** In bash, as nvm does it: each is the child of a copy of the shell, and its output goes through a pipe. */
const LOOP = `
for round in $(seq ${options.rounds}); do
  [ $SECONDS -lt ${options.seconds} ] || break
  for command in ${COMMANDS.map((command) => `'${command}'`).join(' ')}; do
    out=$($command 2>/tmp/errors-$1); code=$?
    echo "start $code $command"
    [ $code -eq 0 ] && [ -n "$out" -o "$command" = 'node -e 0' ] || { echo "BAD $code after $SECONDS s: $command, it said: $out"; head -c 3000 /tmp/errors-$1; }
  done
done`;

const editor = await openPage({ address: '' });
let bad = 0;
try {
  const engine = await engineOf(editor.page);
  await start(engine, 'starts', { Image: options.image, Cmd: ['sleep', 'infinity'] });
  await engine.cauldron.files.write({ container: 'starts' }, '/loop.sh', new TextEncoder().encode(LOOP));
  const loops = await Promise.all(Array.from({ length: Number(options.loops) }, (_, number) => begin(engine, 'starts', `bash /loop.sh ${number}`)));
  // What the page says at that moment is gone among a thousand lines later.
  console.log('the programs:', JSON.stringify((await engine.cauldron.machine()).programs));
  const seen = new Map<object, number>();
  // On Linux, a page may only take so much memory. A thread that gets none for its stack ends its program without a word.
  const memories: string[] = [];
  let most = 8;
  const largest = () => memoryOf(editor.page.browser()).filter((line) => line.includes(' renderer: ')).sort((a, b) => sizeOf(b) - sizeOf(a))[0] ?? 'no /proc here';
  const watch = setInterval(() => {
    memories.push(largest());
    if (sizeOf(memories.at(-1)!) > most) {
      most = sizeOf(memories.at(-1)!) + 0.5;
      console.log(`${memories.at(-1)}\n${partsOf(editor.page.browser()).join('\n')}`);
    }
    for (const loop of loops) {
      const count = loop.output.split('\nBAD ').length;
      if (count > (seen.get(loop) ?? 1)) console.log(`${new Date().toISOString()} a bad end. The largest renderer in the 5 s before: ${memories.slice(-10).join(' | ')}\nThe console of the page:\n${editor.log.slice(-25).join('\n')}\n--`);
      seen.set(loop, count);
    }
  }, 500);
  await Promise.race([Promise.all(loops.map(({ ended }) => ended)), sleep((Number(options.seconds) + 60) * 1000).then(() => { bad++; console.log('A loop did not end: a start hangs.'); })]);
  clearInterval(watch);
  console.log(`The most that a renderer had: ${memories.sort((a, b) => sizeOf(b) - sizeOf(a))[0]}`);
  const lines = loops.flatMap(({ output }) => output.split('\n'));
  for (const command of COMMANDS) {
    const codes = lines.filter((line) => line.startsWith('start ') && line.endsWith(` ${command}`)).map((line) => line.split(' ')[1]!);
    const wrong = codes.filter((code) => code !== '0');
    console.log(`${command}: ${codes.length} starts, ${wrong.length} ended badly${wrong.length ? `, with ${[...new Set(wrong)].join(', ')}` : ''}`);
  }
  const rest = lines.filter((line) => line && !line.startsWith('start '));
  bad += rest.length;
  console.log(rest.slice(0, 200).join('\n'));
} catch (error) {
  bad++;
  console.log('FAILED:', error, editor.log.slice(-20).join('\n'));
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(bad ? 1 : 0);

/** In GB, of a line from memoryOf. */
function sizeOf(line: string): number {
  return Number(/: ([\d.]+) GB/.exec(line)?.[1] ?? 0);
}
