// Tests that a call only begins if there is enough room for it on the kernel's own stack.
// Behind the end of that stack is memory of others, and the browser only looks after the
// native one.
//   node test/stack.mjs
import { limitThisScript } from '../../tools/limit.ts';
import { buildKernel, instantiate, startThreads } from './checks.mjs';

limitThisScript({ megabytes: 3000, seconds: 300 });
/** As in thread.rs. */
const STACK_SIZE = 65_536;
const STACK_FOR_CALL = 48 << 10;

const memory = new WebAssembly.Memory({ initial: 64, maximum: 65536, shared: true });
const kernel = instantiate(buildKernel(), memory);
const [{ thread, pass, stack }] = startThreads(kernel, memory, 1);
kernel['host.attach'](thread, pass, stack);
kernel['host.run']();

/** Makes a call with this many bytes left. Returns what the program sees. */
function callWith(left) {
  kernel['host.set_stack_pointer'](stack - STACK_SIZE + left);
  try {
    kernel['wosix_1.getppid']();
    return 'an answer';
  } catch (error) {
    return kernel['host.is_inside']() ? `a kernel that broke: ${error}` : 'a refusal';
  }
}

const expected = [
  [STACK_SIZE, 'an answer'],
  [STACK_FOR_CALL + 256, 'an answer'],
  [STACK_FOR_CALL - 256, 'a refusal'],
  [0, 'a refusal'],
  // A refused call has changed nothing.
  [STACK_SIZE, 'an answer'],
];
for (const [left, answer] of expected) {
  const actual = callWith(left);
  if (actual !== answer) throw new Error(`With ${left} bytes left, a call gets ${actual} instead of ${answer}`);
}
console.log('Calls without enough room on the kernel stack are refused');
