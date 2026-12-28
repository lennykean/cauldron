// Makes `functions.txt`: exact results for the functions of the x87 unit, such as `fsin`.
//
//     node cpu/crates/x64-check/functions.ts
//
// Real CPUs differ in the last bit, and QEMU calculates most of these with less precision. So
// these results come from `bc`, which can calculate with any number of digits. The test allows
// the error that Intel's manual allows.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const COUNT = 150;
/** Decimal digits behind the point. */
const DIGITS = 110;

/** `significand * 2^(exponent - 63)` */
type Extended = { negative: boolean; exponent: number; significand: bigint };

let state = 0x9e3779b97f4a7c15n;
function random(bits: number): bigint {
    // xorshift64*, so that everybody gets the same numbers.
    state ^= state >> 12n;
    state = (state ^ (state << 25n)) & 0xffff_ffff_ffff_ffffn;
    state ^= state >> 27n;
    return ((state * 0x2545f4914f6cdd1dn) & 0xffff_ffff_ffff_ffffn) >> BigInt(64 - bits);
}

function between(least: number, most: number): number {
    return least + (Number(random(32)) % (most - least + 1));
}

/** Half of the numbers have only a few bits. */
function number(least: number, most: number, negative = random(1) === 1n): Extended {
    const kept = random(1) === 1n ? 0n : random(6);
    const significand = (((1n << 63n) | random(63)) >> kept) << kept;
    return { negative, exponent: between(least, most), significand };
}

/** The number for `bc`. */
function text({ negative, exponent, significand }: Extended): string {
    return `(${negative ? "-" : ""}${significand}*2^(${exponent - 63}))`;
}

type Function = { name: string; inputs: () => [Extended, Extended?]; value: (x: string, y: string) => string };

// `t` and `u` are the sine and the cosine. The unit subtracts the nearest multiple of pi / 2, but
// only knows 66 bits of pi, as the manual says. So the sine of a large angle is not that of the
// real pi.
const DEFINITIONS = `
h = ${0xc90fdaa22168c234cn} * 2^-67
define q(x) { auto s, n; n = x/h + 1/2; if (x < 0) n = n - 1; s = scale; scale = 0; n = n/1; scale = s; return n }
define m(n) { auto s; s = scale; scale = 0; n = ((n % 4) + 4) % 4; scale = s; return n }
define t(x) { auto n, z; n = q(x); z = x - n*h; n = m(n)
  if (n == 0) return s(z); if (n == 1) return c(z); if (n == 2) return -s(z); return -c(z) }
define u(x) { auto n, z; n = q(x); z = x - n*h; n = m(n)
  if (n == 0) return c(z); if (n == 1) return -s(z); if (n == 2) return -c(z); return s(z) }
p = 4*a(1)
define w(y, x) { auto z; if (x == 0) { if (y > 0) return p/2; return -p/2 }
  z = a(y/x); if (x > 0) return z; if (y > 0) return z + p; return z - p }
define g(x) { return l(x)/l(2) }
`;

/** Small angles, and some that have to be made smaller first. */
const angles = (): [Extended] => [random(2) === 0n ? number(3, 62) : number(-40, 2)];

const FUNCTIONS: Function[] = [
    { name: "fsin", inputs: angles, value: (x) => `t(${x})` },
    { name: "fcos", inputs: angles, value: (x) => `u(${x})` },
    { name: "fptan", inputs: angles, value: (x) => `t(${x})/u(${x})` },
    {
        name: "fpatan",
        inputs: () => [number(-20, 20), number(-20, 20)],
        value: (x, y) => `w(${y}, ${x})`,
    },
    { name: "f2xm1", inputs: () => [number(-60, -1)], value: (x) => `e(${x}*l(2))-1` },
    {
        name: "fyl2x",
        inputs: () => [number(random(1) === 0n ? -1 : -100, random(1) === 0n ? 0 : 100, false), number(-9, 9)],
        value: (x, y) => `${y}*g(${x})`,
    },
    {
        // The manual only defines this for a small x.
        name: "fyl2xp1",
        inputs: () => [number(-60, -3), number(-9, 9)],
        value: (x, y) => `${y}*g(1+${x})`,
    },
];

const cases = FUNCTIONS.flatMap((f) => Array.from({ length: COUNT }, () => ({ f, inputs: f.inputs() })));
const lines = cases.map(({ f, inputs: [x, y] }) => f.value(text(x), y ? text(y) : ""));
const program = `scale=${DIGITS}\n${DEFINITIONS}${lines.join("\n")}\n`;
const output = execFileSync("bc", ["-l"], {
    input: program,
    encoding: "utf8",
    env: { ...process.env, BC_LINE_LENGTH: "0" },
    maxBuffer: 1 << 26,
});
const results = output.trim().split("\n");
if (results.length !== cases.length) throw new Error(`${results.length} results: ${output.slice(0, 500)}`);

const table = cases.map(({ f, inputs }, index) => {
    const operands = inputs.map((input) => (input ? pack(input) : "")).join(" ");
    return `${f.name} ${operands} ${toBinary(results[index]!)}`;
});
writeFileSync(join(import.meta.dirname, "functions.txt"), table.join("\n") + "\n");
console.log(`${table.length} results`);

/** The 80 bits of a number. */
function pack({ negative, exponent, significand }: Extended): string {
    const field = BigInt(exponent + 16383 + (negative ? 0x8000 : 0));
    return ((field << 64n) | significand).toString(16).padStart(20, "0");
}

/** A decimal number as its sign, its exponent, and 96 bits that begin with a 1. */
function toBinary(decimal: string): string {
    const match = /^(-?)(\d*)\.?(\d*)$/.exec(decimal);
    if (!match) throw new Error(decimal);
    const [, sign, whole, fraction] = match;
    const value = BigInt(`${whole}${fraction}` || "0");
    const scale = 10n ** BigInt(fraction!.length);
    // Enough bits, and then the exponent follows from how many there are.
    const shifted = (value << 1024n) / scale;
    const length = shifted.toString(2).length;
    const significand = shifted >> BigInt(length - 96);
    return `${sign || "+"} ${length - 1 - 1024} ${significand.toString(16)}`;
}
