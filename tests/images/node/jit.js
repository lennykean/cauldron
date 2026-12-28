// Code that is hot enough for each of V8's compilers, and assumptions that turn out wrong.
function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}
console.log(fib(30));

let hash = 0;
for (let i = 0; i < 20_000_000; i++) hash = (Math.imul(hash, 31) + i) | 0;
console.log(hash);

class Point {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }
  length() {
    return Math.sqrt(this.x ** 2 + this.y ** 2);
  }
}
let sum = 0;
for (let i = 0; i < 1_000_000; i++) sum += new Point(i, 1).length();
console.log(sum.toFixed(3));

// First only numbers, then something else: the optimized code has to go.
const add = (a, b) => a + b;
let total = 0;
for (let i = 0; i < 1_000_000; i++) total = add(total, i);
console.log(total, add('text', 1), add(0.5, 1), add(1n, 2n));

const floats = new Float64Array(100_000).map((_, i) => Math.sin(i));
console.log(floats.reduce((a, b) => a + b).toFixed(9), floats.toSorted()[0].toFixed(9));
const text = Array.from({ length: 50_000 }, (_, i) => `word${i % 77}`).join(' ');
console.log(text.match(/word7\d?\b/g).length, text.replaceAll('word', '').length, new Set(text.split(' ')).size);
console.log(JSON.stringify(JSON.parse(JSON.stringify(Array.from({ length: 20_000 }, (_, i) => ({ i, name: `n${i}` }))))).length);
console.log(2n ** 200n % 1_000_007n, [3, 1, 2].sort(), new Intl.DateTimeFormat('de', { dateStyle: 'long', timeZone: 'UTC' }).format(0));
