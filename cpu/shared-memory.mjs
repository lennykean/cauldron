// The source of the module for access to the shared memory. A part of it is so regular that this
// writes it.
import { readFileSync } from 'node:fs';

const file = new URL('./crates/emulator/src/shared-memory.wat', import.meta.url);

/** What wasm-as needs to compile this and everything else in this folder. */
export const allowed = ['threads', 'bulk-memory', 'multimemory', 'mutable-globals', 'simd', 'relaxed-simd', 'sign-ext',
  'nontrapping-float-to-int', 'reference-types', 'multivalue', 'tail-call'].map((name) => `--enable-${name}`).join(' ');

export const sharedMemory = () => readFileSync(file, 'utf8').replace('CHANGES', changeFunction());

/** All atomic changes, for every size: the same pattern 24 times. The order is that of `Change`. */
function changeFunction() {
  const changes = ['add', 'sub', 'and', 'or', 'xor', 'xchg'];
  const sizes = [[1, 'rmw8', '_u'], [2, 'rmw16', '_u'], [4, 'rmw32', '_u'], [8, 'rmw', '']];
  const functions = sizes.map(([size, kind, suffix]) => `
  (func $change${size} (param $place i32) (param $change i32) (param $operand i64) (result i64)
    ${changes.toReversed().map((name) => `(block $${name}`).join(' ')}
      (br_table ${changes.map((name) => `$${name}`).join(' ')} (local.get $change))${changes.map((name) => `)
      (return (i64.atomic.${kind}.${name}${suffix} $shared (local.get $place) (local.get $operand)))`).join('')})`);
  return `${functions.join('\n')}

  (func (export "change") (param $place i32) (param $size i32) (param $change i32) (param $operand i64) (result i64)
    (call $check (local.get $place))
    (block $8 (block $4 (block $2 (block $1
      (br_table $8 $1 $2 $8 $4 $8 (local.get $size)))
      (return (call $change1 (local.get $place) (local.get $change) (local.get $operand))))
      (return (call $change2 (local.get $place) (local.get $change) (local.get $operand))))
      (return (call $change4 (local.get $place) (local.get $change) (local.get $operand))))
    (call $change8 (local.get $place) (local.get $change) (local.get $operand)))`;
}
