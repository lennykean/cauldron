// `internalBinding('performance')`: node_perf.cc and histogram.cc.

import { description } from '../environment.ts';
import { HandleWrap } from '../handle.ts';
import { now, timeOrigin } from '../natives.ts';

const HIDDEN = {
  NODE_PERFORMANCE_ENTRY_TYPE_GC: 0,
  NODE_PERFORMANCE_ENTRY_TYPE_HTTP: 1,
  NODE_PERFORMANCE_ENTRY_TYPE_HTTP2: 2,
  NODE_PERFORMANCE_ENTRY_TYPE_NET: 3,
  NODE_PERFORMANCE_ENTRY_TYPE_DNS: 4,
  NODE_PERFORMANCE_ENTRY_TYPE_QUIC: 5,
  NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN_TIMESTAMP: 0,
  NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN: 1,
  NODE_PERFORMANCE_MILESTONE_ENVIRONMENT: 2,
  NODE_PERFORMANCE_MILESTONE_NODE_START: 3,
  NODE_PERFORMANCE_MILESTONE_V8_START: 4,
  NODE_PERFORMANCE_MILESTONE_LOOP_START: 5,
  NODE_PERFORMANCE_MILESTONE_LOOP_EXIT: 6,
  NODE_PERFORMANCE_MILESTONE_BOOTSTRAP_COMPLETE: 7,
};

const milestones = new Float64Array(8);
let began = 0;

/** The process begins now, on the clock of the browser. Milestones are nanoseconds on the machine's own. */
export function beginMeasuring(offset: number): void {
  began = now();
  const start = (began + offset) * 1e6;
  milestones.fill(-1);
  milestones[HIDDEN.NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN_TIMESTAMP] = (timeOrigin + began) * 1000;
  for (const name of ['TIME_ORIGIN', 'ENVIRONMENT', 'NODE_START', 'V8_START'] as const) {
    milestones[HIDDEN[`NODE_PERFORMANCE_MILESTONE_${name}`]] = start;
  }
}

const mark = (milestone: number): void => {
  milestones[milestone] = milestones[HIDDEN.NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN]! + (now() - began) * 1e6;
};
export const markLoopStart = (): void => mark(HIDDEN.NODE_PERFORMANCE_MILESTONE_LOOP_START);

/** Counts how often each value occurs. Node's keeps only three digits, and this one all. */
class Histogram {
  #counts = new Map<number, number>();
  #sorted: [value: number, count: number][] | undefined;
  #count = 0;
  #exceeds = 0;
  #last = 0;
  readonly #lowest: number;
  readonly #highest: number;

  constructor(lowest = 1, highest = Number.MAX_SAFE_INTEGER) {
    this.#lowest = Number(lowest);
    this.#highest = Number(highest);
  }

  #values(): [value: number, count: number][] {
    return (this.#sorted ??= [...this.#counts].sort(([a], [b]) => a - b));
  }

  record(value: number | bigint, times = 1): void {
    const number = Number(value);
    if (number > this.#highest || number < 0) {
      this.#exceeds++;
      return;
    }
    const kept = Math.max(number, this.#lowest);
    this.#counts.set(kept, (this.#counts.get(kept) ?? 0) + times);
    this.#count += times;
    this.#sorted = undefined;
  }

  recordDelta(): void {
    const time = Math.round(now() * 1e6);
    if (this.#last) this.record(time - this.#last);
    this.#last = time;
  }

  add(other: Histogram): void {
    for (const [value, count] of other.#counts) this.record(value, count);
  }

  reset(): void {
    this.#counts.clear();
    this.#sorted = undefined;
    this.#count = this.#exceeds = this.#last = 0;
  }

  count(): number { return this.#count; }
  countBigInt(): bigint { return BigInt(this.#count); }
  exceeds(): number { return this.#exceeds; }
  exceedsBigInt(): bigint { return BigInt(this.#exceeds); }
  min(): number { return this.#values()[0]?.[0] ?? 9_223_372_036_854_776_000; }
  minBigInt(): bigint { return this.#count ? BigInt(this.min()) : 9_223_372_036_854_775_807n; }
  max(): number { return this.#values().at(-1)?.[0] ?? 0; }
  maxBigInt(): bigint { return BigInt(this.max()); }
  mean(): number { return this.#values().reduce((sum, [value, count]) => sum + value * count, 0) / this.#count; }

  stddev(): number {
    const mean = this.mean();
    return Math.sqrt(this.#values().reduce((sum, [value, count]) => sum + count * (value - mean) ** 2, 0) / this.#count);
  }

  percentile(percent: number): number {
    let left = Math.max(Math.ceil((percent / 100) * this.#count), 1);
    for (const [value, count] of this.#values()) {
      left -= count;
      if (left <= 0) return value;
    }
    return 0;
  }

  percentileBigInt(percent: number): bigint { return BigInt(this.percentile(percent)); }

  percentiles(map: Map<number, number>): void {
    // Steps that become smaller towards the end, as in HdrHistogram.
    map.set(0, this.percentile(0));
    for (let step = 50, at = 50; at < 100 && this.#count; step /= 2, at += step) {
      map.set(at, this.percentile(at));
      if (this.percentile(at) === this.max()) break;
    }
    map.set(100, this.max());
  }

  percentilesBigInt(map: Map<number, bigint>): void {
    const plain = new Map<number, number>();
    this.percentiles(plain);
    for (const [percent, value] of plain) map.set(percent, BigInt(value));
  }
}

/** How late the loop is. `lib/` turns it on and off. */
class DelayHistogram extends HandleWrap {
  constructor() {
    super('ELDHISTOGRAM');
    Object.defineProperties(this, Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(Histogram.prototype))
      .filter(([name]) => name !== 'constructor')
      .map(([name, { value }]) => [name, { value: value.bind(this.#values), configurable: true }])));
  }

  readonly #values = new Histogram();
  start(): void {}
  stop(): void {}
}

export const makePerformance = () => ({
  Histogram,
  SlidingWindowHistogram: Histogram,
  setupObservers() {},
  updateGarbageCollectionTracking() {},
  notify() {},
  loopIdleTime: () => 0,
  createELDHistogram: () => new DelayHistogram(),
  markBootstrapComplete: () => mark(HIDDEN.NODE_PERFORMANCE_MILESTONE_BOOTSTRAP_COMPLETE),
  uvMetricsInfo() {},
  now: () => now() - began,
  observerCounts: new Uint32Array(6),
  milestones,
  uvMetricsBuffer: new Float64Array(3),
  uvMetricsBigIntBuffer: new BigUint64Array(3),
  constants: Object.defineProperties({ ...description.performance }, Object.fromEntries(
    Object.entries(HIDDEN).map(([name, value]) => [name, { value, enumerable: false }]),
  )),
});
