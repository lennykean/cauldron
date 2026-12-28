// A program that runs out of its stack in the middle of something with files, and goes on. Prints the same with every Node 24.
const fs = require('fs'), { execFileSync } = require('child_process');
const file = '/tmp/deep.txt', text = 'the right answer', other = '/tmp/other.txt';
fs.writeFileSync(file, text);
fs.writeFileSync(other, 'abc');
const acts = {
  read: () => fs.readFileSync(file, 'utf8') === text,
  list: () => fs.readdirSync('/').includes('tmp'),
  look: () => fs.statSync(file).size === text.length,
  start: () => execFileSync('echo', ['one']).toString() === 'one\n',
};
const at = (depth, act) => (depth ? at(depth - 1, act) : act());
function attempt(act) {
  try { return act() ? 'right' : 'WRONG'; }
  catch (error) { if (error instanceof RangeError) return 'too deep'; throw error; }
}

for (const [name, act] of Object.entries(acts)) {
  const probe = (depth) => {
    const result = attempt(() => at(depth, act));
    // The first call after a RangeError must get its own answer, even if the interrupted call was also a stat.
    if (fs.statSync(other).size !== 3 || !act()) throw new Error(`Wrong answer after ${name} (${result})`);
    if (result === 'WRONG') throw new Error(`Wrong answer from ${name}`);
    return result === 'right';
  };
  // Each operation and each engine uses a different amount of stack. Find the limit with the operation itself.
  let low = 0, high = 1 << 20;
  if (!probe(low) || probe(high)) throw new Error(`No stack limit found for ${name}`);
  while (high - low > 1) {
    const middle = (high + low) >>> 1;
    if (probe(middle)) low = middle;
    else high = middle;
  }
  // Exercise nearby frames as well. The compiler can change their sizes while the test runs.
  const steps = name === 'start' ? 30 : 120;
  for (let offset = steps / 2; offset > -steps / 2; offset--) probe(Math.max(0, high + offset));
  console.log(name, 'RangeError, then the right size and the right answer');
}
fs.unlinkSync(other);
fs.unlinkSync(file);
