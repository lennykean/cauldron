// Writes down a program whose translation is wrong, and the last module. Only for Node.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hex } from './differential.mjs';

const folder = fileURLToPath(new URL('../../dist/trial/failed', import.meta.url));

/** The program as text, one instruction in each line. */
export function disassemble(words, start) {
  const input = words.map((word) => [0, 8, 16, 24].map((by) => `0x${((word >>> by) & 0xff).toString(16)}`).join(' ')).join('\n');
  const { stdout, stderr } = spawnSync('llvm-mc', ['--disassemble', '--triple=aarch64', '--mattr=+v8.4a'], { input, encoding: 'utf8' });
  // Without a text for data in the code, which is no instruction.
  const missing = new Set([...(stderr ?? '').matchAll(/^<stdin>:(\d+):/gm)].map((match) => Number(match[1]) - 1));
  const texts = (stdout ?? '').split('\n').filter((line) => line.startsWith('\t') && !line.startsWith('\t.')).map((line) => line.trim().replace('\t', ' '));
  return words.map((word, i) => `${hex(start + 4 * i)}  ${word.toString(16).padStart(8, '0')}  ${missing.has(i) ? '' : (texts.shift() ?? '')}`);
}

/** `differential` and `error` come from a test that has failed. */
export function explain(differential, { code, size, options, fuel, entry, module }) {
  mkdirSync(folder, { recursive: true });
  const words = [...new Uint32Array(differential.one.memory.buffer, code, size / 4)];
  writeFileSync(`${folder}/program.s`, disassemble(words, code).join('\n'));
  if (module) {
    writeFileSync(`${folder}/module.wasm`, module);
    const dis = spawnSync('wasm-dis', ['--enable-threads', '--enable-simd', '--enable-relaxed-simd', '--enable-multimemory', '--enable-tail-call',
      '--enable-sign-ext', '--enable-reference-types', '--enable-bulk-memory', `${folder}/module.wasm`], { encoding: 'utf8' });
    writeFileSync(`${folder}/module.wat`, dis.stdout || dis.stderr);
  }
  console.log(`options ${options}, fuel ${fuel}, entry ${hex(entry)}, ${words.length} instructions. See ${folder}`);
}
