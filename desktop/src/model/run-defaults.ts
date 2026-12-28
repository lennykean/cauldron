import type { CauldronClient } from '@cauldron/api-client';
import { readHomeDefaults, type HomeDefaults } from '../views/settings/home-defaults.ts';
import { homeReference, type RunOptions } from './run-options.ts';
import type { Plan } from './run-plan.ts';

export const defaultsError = 'Cannot read container defaults.';

export async function readRunDefaults(client: CauldronClient, signal?: AbortSignal): Promise<HomeDefaults> {
  try {
    // A standalone run has no project. The project open in the editor does not own it.
    const defaults = await readHomeDefaults(client, undefined, signal);
    signal?.throwIfAborted();
    if (defaults.variables.some((name) => !/^[\w.-]+$/.test(name))) throw new Error(defaultsError);
    const bindings = new Map<string, HomeDefaults['bindings'][number]>();
    for (const binding of defaults.bindings) {
      const previous = bindings.get(binding.target);
      if (previous && (previous.source !== binding.source || previous.readOnly !== binding.readOnly)) throw new Error(defaultsError);
      bindings.set(binding.target, binding);
    }
    return defaults;
  } catch {
    signal?.throwIfAborted();
    throw new Error(defaultsError);
  }
}

type Rows = Pick<RunOptions, 'environment' | 'volumes'>;

/** An edited list replaces the entire suggestion, including when its last row was removed. */
export function runRows(base: Rows, defaults: HomeDefaults, overrides: Partial<Rows> = {}): Rows {
  const names = new Set(base.environment.map(({ name }) => name));
  const paths = new Set(base.volumes.map(({ target }) => target));
  const environment = overrides.environment ?? [...base.environment];
  const volumes = overrides.volumes ?? [...base.volumes];
  if (!overrides.environment) {
    for (const name of defaults.variables) {
      if (names.has(name)) continue;
      names.add(name);
      // Bare -e NAME grants access. A reference checks access again at every start.
      environment.push({ name, value: homeReference(name) });
    }
  }
  if (!overrides.volumes) {
    for (const { source, target, readOnly } of defaults.bindings) {
      if (paths.has(target)) continue;
      paths.add(target);
      volumes.push({ source, target, readOnly, home: true });
    }
  }
  return { environment, volumes };
}

export function withRunDefaults(plan: Plan, defaults: HomeDefaults): Plan {
  const rows = runRows(plan.options, defaults);
  const asks = plan.asks.filter((name) => !rows.environment.some((row) => row.name === name));
  return { ...plan, options: { ...plan.options, ...rows }, asks };
}

/** A field can still be a prefix of another name. Only resolve overrides in a complete command. */
export function preferEdits(options: RunOptions, defaults: HomeDefaults): RunOptions;
export function preferEdits(change: Partial<RunOptions>, defaults: HomeDefaults): Partial<RunOptions>;
export function preferEdits(change: Partial<RunOptions>, defaults: HomeDefaults): Partial<RunOptions> {
  const { environment, volumes } = change;
  if (!environment || !volumes) return change;
  const suggested = (row: RunOptions['volumes'][number]) => row.home && defaults.bindings.some((entry) =>
    row.source === entry.source && row.target === entry.target && row.readOnly === entry.readOnly);
  const paths = new Set(volumes.filter((row) => !suggested(row)).map(({ target }) => target));
  const names = new Set(environment.filter(({ name, value }) => value !== homeReference(name)).map(({ name }) => name));
  return {
    ...change,
    volumes: volumes.filter((row) => !paths.has(row.target) || !suggested(row)),
    environment: environment.filter(({ name, value }) => !names.has(name) || value !== homeReference(name) || !defaults.variables.includes(name)),
  };
}
