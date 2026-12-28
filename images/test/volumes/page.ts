/** Runs in Chrome. The scripts in `test` call the functions in `test`, at the end of this file. */

import type { Actions } from "./worker.ts";

interface Answer<T> {
  value: T;
  /** How long it took, in milliseconds. */
  time: number;
}

class TestWorker {
  #worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  /** Resolves when the worker has loaded and compiled everything. */
  ready = this.#answer<string>();

  #answer<T>(): Promise<Answer<T>> {
    return new Promise((resolve, reject) => {
      this.#worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
      this.#worker.onerror = (event) => reject(new Error(event.message));
    });
  }

  run<A extends keyof Actions>(action: A, ...input: Parameters<Actions[A]>) {
    const answer = this.#answer<Awaited<ReturnType<Actions[A]>>>();
    this.#worker.postMessage({ action, input });
    return answer;
  }

  stop(): void {
    this.#worker.terminate();
  }
}

/** Starts new workers, waits until they are ready, uses them, and stops them. */
async function withWorkers<T>(count: number, use: (workers: TestWorker[]) => Promise<T>): Promise<T> {
  const workers = Array.from({ length: count }, () => new TestWorker());
  try {
    await Promise.all(workers.map((worker) => worker.ready));
    return await use(workers);
  } finally {
    for (const worker of workers) worker.stop();
  }
}

let activeCrashWorker: TestWorker | undefined;
let activeCrashProgress: Int32Array | undefined;

const test = {
  clear: (folder: string) => withWorkers(1, async ([worker]) => (await worker.run("clear", folder)).time),

  copyFolder: (from: string, to: string) =>
    withWorkers(1, async ([worker]) => (await worker.run("copyFolder", from, to)).time),

  /** Benchmarks writing and reading back `count` small files in OPFS. */
  async benchSmallFiles(count: number): Promise<Record<string, number>> {
    await test.clear("bench");
    return await withWorkers(1, async ([worker]) => {
      return (await worker.run("benchSmallFiles", "bench", "bench", count)).value;
    });
  },

  /** Benchmarks single-request latency to a shared volume sleeping in Atomics.wait. */
  async benchVolume(count: number): Promise<Record<string, number>> {
    await test.clear("volbench");
    return await withWorkers(2, async ([server, client]) => {
      const bytes = (await server.run("volumeMemoryBytes")).value;
      const sab = new SharedArrayBuffer(bytes);
      await server.run("volumeServerOpen", "volbench", "vol", sab);
      const serverDone = server.run("volumeServerRun");
      const metrics = (await client.run("volumeBench", sab, count)).value;
      await serverDone;
      return metrics;
    });
  },

  /**
   * Two workers share a volume concurrently while a third worker owns it in Atomics.wait.
   * Verifies immediate cross-worker visibility, watch events, and concurrent append + rename.
   */
  async testMultiWorkerVolume(rounds: number) {
    await test.clear("voltest");
    return await withWorkers(3, async ([server, c1, c2]) => {
      const bytes = (await server.run("volumeMemoryBytes")).value;
      const sab = new SharedArrayBuffer(bytes);
      const syncBuf = new SharedArrayBuffer(64);
      await server.run("volumeServerOpen", "voltest", "shared", sab);
      const serverDone = server.run("volumeServerRun");
      const [res1] = await Promise.all([
        c1.run("volumeMultiClient1", sab, syncBuf, rounds),
        c2.run("volumeMultiClient2", sab, syncBuf, rounds),
      ]);
      // Stop the volume server cleanly from a fresh handle or via c1/c2; connect a quick stopper.
      await withWorkers(1, async ([stopper]) => {
        await stopper.run("volumeBench", sab, 1);
      });
      const summary = (await serverDone).value;
      return { ...res1.value, summary };
    });
  },

  /**
   * Runs `rounds` worker-kill crash tests in OPFS, evolving the volume across kills and checking
   * zero corruption after every single kill.
   */
  async testCrashWorkerKills(rounds: number): Promise<{ kills: number; totalVerifiedOps: number }> {
    await test.clear("crash-before");
    await test.clear("crash-found");
    let totalVerifiedOps = 0;
    let rng = 0x1234_5678;
    const nextRand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };

    for (let round = 0; round < rounds; round++) {
      const seed = 1000 + round;
      const fresh = round % 5 === 0;
      if (fresh) {
        await test.clear("crash-before");
        await test.clear("crash-found");
      } else {
        await test.copyFolder("crash-found", "crash-before");
      }

      const sab = new SharedArrayBuffer(16);
      const progress = new Int32Array(sab);
      const maxOps = 500_000;
      const writer = new TestWorker();
      await writer.ready;
      const writePromise = writer.run("crashWrite", "crash-found", "crash", seed, maxOps, sab);
      writePromise.catch(() => {});

      // Wait until at least 1 op completes, then sleep a random 2..45 ms and terminate mid-flight!
      const waitStart = performance.now();
      while (Atomics.load(progress, 0) === 0 && performance.now() - waitStart < 5000) {
        await new Promise((r) => setTimeout(r, 1));
      }
      const delayMs = 2 + (nextRand() % 44);
      await new Promise((r) => setTimeout(r, delayMs));
      writer.stop();

      // Chrome interrupts a busy synchronous Wasm worker after ~1-2s and releases its OPFS lock.
      const verified = await withWorkers(1, async ([checker]) => {
        for (let attempt = 0; ; attempt++) {
          const done = Atomics.load(progress, 0);
          try {
            const n = (await checker.run("crashCheck", fresh ? null : "crash-before", "crash-found", "crash", seed, done)).value;
            if (n >= maxOps) throw new Error(`writer finished (${n}) instead of being killed mid-flight`);
            return n;
          } catch (err) {
            if (attempt < 300 && String(err).includes("NoModificationAllowedError")) {
              await new Promise((r) => setTimeout(r, 20));
              continue;
            }
            throw err;
          }
        }
      });
      totalVerifiedOps += verified;
    }
    return { kills: rounds, totalVerifiedOps };
  },

  /** Starts a crash writer worker in OPFS for external Chrome-process kill tests. */
  async startExternalCrashWriter(seed: number, fresh: boolean): Promise<void> {
    if (fresh) {
      await test.clear("ext-before");
      await test.clear("ext-found");
    } else {
      await test.copyFolder("ext-found", "ext-before");
    }
    const sab = new SharedArrayBuffer(16);
    activeCrashProgress = new Int32Array(sab);
    activeCrashWorker = new TestWorker();
    await activeCrashWorker.ready;
    activeCrashWorker.run("crashWrite", "ext-found", "crash", seed, 500_000, sab).catch(() => {});
  },

  /** Reads the committed op count from the running external crash writer. */
  getExternalCrashDone(): number {
    return activeCrashProgress ? Atomics.load(activeCrashProgress, 0) : 0;
  },

  /** Checks the surviving OPFS volume after the Chrome process was hard-killed and restarted. */
  async checkExternalCrash(seed: number, done: number, fresh: boolean): Promise<number> {
    return await withWorkers(1, async ([checker]) => {
      return (await checker.run("crashCheck", fresh ? null : "ext-before", "ext-found", "crash", seed, done)).value;
    });
  },
};

/** The program that controls the browser calls this. */
const run = (action: keyof typeof test, ...input: unknown[]) => (test[action] as (...input: unknown[]) => unknown)(...input);

Object.assign(globalThis, { run });
