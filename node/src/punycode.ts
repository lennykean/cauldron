// Names of hosts in other alphabets, RFC 3492.

const BASE = 36;

/** The number that a letter stands for, or 36. */
function digit(code: number): number {
  if (code >= 48 && code < 58) return code - 22;
  if (code >= 65 && code < 91) return code - 65;
  if (code >= 97 && code < 123) return code - 97;
  return BASE;
}

function adapt(delta: number, count: number, isFirst: boolean): number {
  let rest = Math.floor(delta / (isFirst ? 700 : 2));
  rest += Math.floor(rest / count);
  let k = 0;
  for (; rest > 455; k += BASE) rest = Math.floor(rest / 35);
  return k + Math.floor((36 * rest) / (rest + 38));
}

function decode(text: string): string | undefined {
  const end = text.lastIndexOf('-');
  const output = Array.from(text.slice(0, Math.max(end, 0)), (letter) => letter.codePointAt(0)!);
  let [n, i, bias] = [128, 0, 72];
  for (let at = end < 0 ? 0 : end + 1; at < text.length; ) {
    const before = i;
    for (let weight = 1, k = BASE; ; k += BASE) {
      const value = at < text.length ? digit(text.charCodeAt(at++)) : BASE;
      if (value >= BASE) return undefined;
      i += value * weight;
      const threshold = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (value < threshold) break;
      weight *= BASE - threshold;
    }
    bias = adapt(i - before, output.length + 1, before === 0);
    n += Math.floor(i / (output.length + 1));
    i %= output.length + 1;
    if (n > 0x10ffff) return undefined;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

export const toUnicode = (domain: string): string => domain.split('.')
  .map((label) => (label.startsWith('xn--') ? decode(label.slice(4)) ?? label : label)).join('.');
