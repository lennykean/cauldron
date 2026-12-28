// Reads the raw numbers in results/ and calculates what the tables show.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './loader.mjs';

export const load = (name) => JSON.parse(readFileSync(join(root, 'results', `${name}.json`)));

export const median = (list) => {
  const sorted = list.toSorted((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
};

/** All times of a variant, from all runs of a benchmark. */
export const samples = (saved, program, name) => saved.runs.flatMap((run) => run.programs[program][name].times);

/** How much longer a variant takes. Compares it with the first variant of the same round. */
export function ratio(saved, program, name, runs = saved.runs) {
  const base = saved.options.variants[0];
  return median(runs.flatMap(({ programs: { [program]: p } }) =>
    p[name].times.map((ms, i) => ms / p[base].times[i])));
}
