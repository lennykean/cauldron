// Round numbers for the top of a chart.

const DECIMAL = [1, 2, 5, 10];
/** 1, 2, 4 ... 512 KiB, and then MiB again. */
const isBinary = (value: number) => 2 ** Math.ceil(Math.log2(value));

/** A little more than a round number still counts as it: 101% CPU is no reason for a scale to 200%. */
const TOLERANCE = 1.02;

/** The smallest round number that is not below the value. */
export function roundUp(value: number, kind: 'decimal' | 'binary', least: number): number {
  const wanted = Math.max(value / TOLERANCE, least);
  if (kind === 'binary') return isBinary(wanted);
  const power = 10 ** Math.floor(Math.log10(wanted));
  return DECIMAL.find((step) => step * power >= wanted * 0.9999)! * power;
}
