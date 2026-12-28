// What one container uses over time, from the totals that Docker sends once per second.

import type { ContainerStats, DockerClient } from '@cauldron/api-client';
import { Cell } from './cell.ts';
import { Series } from './series.ts';

/** CPUs, bytes of memory, and bytes per second. */
export interface Sample {
  time: number;
  cpu: number;
  memory: number;
  received: number;
  sent: number;
  read: number;
  written: number;
}

export type Measure = Exclude<keyof Sample, 'time'>;

const MEASURES: Measure[] = ['cpu', 'memory', 'received', 'sent', 'read', 'written'];
const RETRY_AFTER = 1000;

/** Totals, and when they were true. */
type Totals = Omit<Sample, 'memory'>;

export class Statistics {
  readonly latest = new Cell<Sample | undefined>(undefined);
  readonly series = Object.fromEntries(MEASURES.map((name) => [name, new Series()])) as Record<Measure, Series>;
  /** In bytes, or undefined without a limit of its own. */
  limit: number | undefined;
  #last: Totals | undefined;

  add(stats: ContainerStats): void {
    const totals = totalsOf(stats);
    // Between two starts, Docker sends lines without numbers.
    if (!totals || stats.memory_stats.usage === undefined) return this.pause();
    const last = this.#last;
    this.#last = totals;
    this.limit = stats.memory_stats.limit;
    if (!last || totals.time <= last.time) return;
    const seconds = (totals.time - last.time) / 1000;
    const speed = (name: keyof Totals) => Math.max(0, totals[name] - last[name]) / seconds;
    const sample: Sample = {
      time: totals.time,
      cpu: speed('cpu'),
      // As `docker stats` counts it.
      memory: stats.memory_stats.usage - (stats.memory_stats.stats?.inactive_file ?? 0),
      received: speed('received'),
      sent: speed('sent'),
      read: speed('read'),
      written: speed('written'),
    };
    for (const name of MEASURES) this.series[name].add(sample.time, sample[name]);
    this.latest.set(sample);
  }

  /** The container has ended. */
  pause(): void {
    this.#last = undefined;
    this.latest.set(undefined);
  }

  async follow(docker: DockerClient, id: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const stats of await docker.containers.stats(id, { signal })) this.add(stats);
      } catch {
        // Too old an engine, or the connection is gone. There is nothing to show until this works.
      }
      this.pause();
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }
}

function totalsOf({ read, cpu_stats, networks, blkio_stats }: ContainerStats): Totals | undefined {
  const time = Date.parse(read);
  // The year 1 stands for a container that does not run.
  if (!(time > 0)) return undefined;
  const network = Object.values(networks ?? {});
  const disk = (wanted: string) => (blkio_stats.io_service_bytes_recursive ?? []).reduce((sum, { op, value }) => sum + (op.toLowerCase() === wanted ? value : 0), 0);
  return {
    time,
    cpu: cpu_stats.cpu_usage.total_usage / 1e9,
    received: network.reduce((sum, { rx_bytes }) => sum + rx_bytes, 0),
    sent: network.reduce((sum, { tx_bytes }) => sum + tx_bytes, 0),
    read: disk('read'),
    written: disk('write'),
  };
}
