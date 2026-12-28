// Shows what is different between two texts, line by line.

/** The lines that only one of them has, with two lines around them. Null if they are the same. */
export function difference(expected: string, actual: string, maxLines = 40): string | null {
  if (expected === actual) return null;
  const a = expected.split('\n');
  const b = actual.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) endA--, endB--;

  const changes = compare(a.slice(start, endA), b.slice(start, endB));
  const all = [
    ...a.slice(Math.max(0, start - 2), start).map((line) => `  ${line}`),
    ...changes,
    ...a.slice(endA, endA + 2).map((line) => `  ${line}`),
  ];
  const shown: string[] = [];
  // Long parts that are the same say nothing.
  for (let i = 0; i < all.length; i++) {
    const near = all.slice(Math.max(0, i - 2), i + 3).some((line) => line[0] !== ' ');
    if (near) shown.push(show(all[i]));
    else if (shown.at(-1) !== '  ...') shown.push('  ...');
  }
  if (shown.length > maxLines) {
    const left = shown.length - maxLines;
    return [...shown.slice(0, maxLines), `  ... and ${left} more lines`].join('\n');
  }
  return shown.join('\n');
}

/** Makes characters visible that a terminal does not show. */
function show(line: string): string {
  const text = line.replace(/[^\x20-\x7e\u00a1-\uffff]/g, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
  return text.length > 300 ? `${text.slice(0, 300)}... (${text.length} characters)` : text;
}

/** The longest common lines, or everything if the texts are too long for that. */
function compare(a: string[], b: string[]): string[] {
  if (a.length * b.length > 4_000_000) return [...a.map((line) => `- ${line}`), ...b.map((line) => `+ ${line}`)];
  const width = b.length + 1;
  const lengths = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i * width + j] =
        a[i] === b[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const lines: string[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i++, j++;
    } else if (j >= b.length || (i < a.length && lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
      lines.push(`- ${a[i++]}`);
    } else {
      lines.push(`+ ${b[j++]}`);
    }
  }
  return lines;
}
