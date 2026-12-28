// Heat stands for CPU time, everywhere. Zero is a container that waits, and one is a whole CPU.

/** Small loads have to be visible too: 1% of a CPU is a tenth of the scale, and 25% is half of it. */
export const heatOf = (cpu: number): number => Math.min(1, Math.sqrt(Math.max(0, cpu)));

/** Programs that wait still use a little time now and then. Nobody could see such small changes, but pictures would never rest. */
export const settledHeat = (before: number, cpu: number): number => {
  const heat = heatOf(cpu);
  return Math.abs(heat - before) < 0.035 && heat > 0 ? before : heat;
};

const STEPS = 4;

/** A CSS color. The steps of the scale are in tokens.css, for both themes. */
export function heatColor(heat: number): string {
  const place = Math.min(1, Math.max(0, heat)) * STEPS;
  const step = Math.min(STEPS - 1, Math.floor(place));
  const rest = Math.round((place - step) * 100);
  if (rest === 0) return `var(--heat-${step})`;
  return `color-mix(in oklab, var(--heat-${step + 1}) ${rest}%, var(--heat-${step}))`;
}
