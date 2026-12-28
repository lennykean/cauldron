/** A worker that does one thing at a time for the test page. */

import init, {
  VolumeHandle,
  VolumeWorker,
  benchSmallFiles,
  crashCheck,
  crashWrite,
  volumeMemoryBytes,
} from "../../dist/bindings/wci_images_web_tests.js";
import { PrivateStorage } from "./storage.ts";

let volWorker: VolumeWorker | undefined;

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const actions = {
  async clear(folder: string): Promise<void> {
    const storage = await PrivateStorage.in(folder);
    for (const name of await storage.list()) await storage.delete(name);
  },

  async copyFolder(fromFolder: string, toFolder: string): Promise<void> {
    const from = await PrivateStorage.in(fromFolder);
    const to = await PrivateStorage.in(toFolder);
    for (const name of await to.list()) await to.delete(name);
    const buf = new Uint8Array(64 * 1024);
    for (const name of await from.list()) {
      const src = await from.open(name, "read");
      const dst = await to.open(name, "write");
      try {
        const total = from.size(src);
        to.resize(dst, 0);
        let pos = 0;
        while (pos < total) {
          const slice = buf.subarray(0, Math.min(buf.length, total - pos));
          const read = from.read(src, pos, slice);
          if (read === 0) break;
          to.write(dst, pos, slice.subarray(0, read));
          pos += read;
        }
        to.flush(dst);
      } finally {
        from.close(src);
        to.close(dst);
      }
    }
  },

  volumeMemoryBytes: () => volumeMemoryBytes(),

  async benchSmallFiles(folder: string, name: string, count: number): Promise<Record<string, number>> {
    const storage = await PrivateStorage.in(folder);
    return JSON.parse(await benchSmallFiles(storage, name, count));
  },

  async crashWrite(
    folder: string,
    name: string,
    seed: number,
    maxOps: number,
    progress: SharedArrayBuffer,
  ): Promise<number> {
    const storage = await PrivateStorage.in(folder);
    return await crashWrite(storage, name, seed, maxOps, progress);
  },

  async crashCheck(
    beforeFolder: string | null,
    foundFolder: string,
    name: string,
    seed: number,
    done: number,
  ): Promise<number> {
    const before = beforeFolder ? await PrivateStorage.in(beforeFolder) : undefined;
    const found = await PrivateStorage.in(foundFolder);
    return await crashCheck(before, beforeFolder ? name : undefined, found, name, seed, done);
  },

  async volumeServerOpen(folder: string, name: string, buffer: SharedArrayBuffer): Promise<void> {
    const storage = await PrivateStorage.in(folder);
    volWorker = await VolumeWorker.open(name, storage, buffer);
  },

  volumeServerRun(): Record<string, number> {
    const summary = JSON.parse(volWorker!.run());
    volWorker!.free();
    volWorker = undefined;
    return summary;
  },

  volumeBench(buffer: SharedArrayBuffer, count: number): Record<string, number> {
    const client = VolumeHandle.connect(buffer);
    try {
      client.benchAttributes(1000);
      const t0 = performance.now();
      client.benchAttributes(count);
      const attrUs = ((performance.now() - t0) * 1000) / count;

      const root = client.root();
      const node = client.create(root, "bench4k", false, 1);
      client.write(node, 0, new Uint8Array(4096).fill(0x5a), false, 1);
      client.benchRead(node, 1000, 4096);
      const t1 = performance.now();
      client.benchRead(node, count, 4096);
      const readUs = ((performance.now() - t1) * 1000) / count;
      client.release(node);
      client.disconnect();
      client.stopWorker();
      return { requests: count, attributesUs: attrUs, read4kUs: readUs };
    } finally {
      client.free();
    }
  },

  /**
   * Client 1 in the multi-worker volume test: watches a directory, verifies watch events and
   * immediate visibility of Client 2's changes, then concurrently appends & renames with Client 2.
   */
  volumeMultiClient1(
    buffer: SharedArrayBuffer,
    syncBuf: SharedArrayBuffer,
    rounds: number,
  ): { events: Array<{ watch: number; what: string; name: string; cookie: number; isDirectory: boolean }>; readSeen: string; lines: number } {
    const sync = new Int32Array(syncBuf);
    const client = VolumeHandle.connect(buffer);
    try {
      const root = client.root();
      const dir = client.create(root, "shared", true, 1);
      const log = client.create(root, "log", false, 1);
      client.watch(dir, 1);
      // Signal Client 2 that watch is installed and `shared` + `log` exist.
      Atomics.store(sync, 0, 1);
      Atomics.notify(sync, 0);

      // Collect all 10 expected watch events produced by Client 2's sequence:
      // Created(a), Written(a), Attributes(a), Created(b), Written(b), MovedFrom(b), MovedTo(a), Removed(a), Created(keep), Written(keep)
      const events: Array<{ watch: number; what: string; name: string; cookie: number; isDirectory: boolean }> = [];
      const deadline = performance.now() + 10_000;
      while (events.length < 10 && performance.now() < deadline) {
        let raw = client.nextEvent();
        while (raw !== undefined) {
          events.push(JSON.parse(raw));
          raw = client.nextEvent();
        }
        if (events.length < 10) client.waitForEvent(100);
      }

      // Verify Client 2's surviving file is immediately visible to Client 1.
      const keep = client.lookup(dir, "keep");
      const readSeen = decode(client.read(keep, 0, 4096));
      client.release(keep);
      client.stopWatching(dir, 1);

      // Barrier: start concurrent stress simultaneously with Client 2.
      Atomics.store(sync, 1, 1);
      Atomics.notify(sync, 1);
      while (Atomics.load(sync, 2) === 0) Atomics.wait(sync, 2, 0, 100);

      const mine = client.create(root, "w1", true, 10);
      for (let i = 0; i < rounds; i++) {
        client.write(log, 0, encode(`w1:${i}\n`), true, 100 + i);
        const tmp = client.create(mine, "tmp", false, 100 + i);
        client.write(tmp, 0, encode(`state-w1-${i}\n`), false, 100 + i);
        client.release(tmp);
        client.rename(mine, "tmp", root, "latest", 100 + i);
        const cur = client.lookup(root, "latest");
        const content = decode(client.read(cur, 0, 1024));
        client.release(cur);
        if (!content.startsWith("state-w") || !content.endsWith("\n")) {
          throw new Error(`torn read on latest: ${JSON.stringify(content)}`);
        }
      }

      // Wait for Client 2 to finish concurrent phase.
      Atomics.store(sync, 3, 1);
      Atomics.notify(sync, 3);
      while (Atomics.load(sync, 4) === 0) Atomics.wait(sync, 4, 0, 100);

      // Verify every line from both workers is present and complete in `log`.
      const fullLog: string[] = [];
      let pos = 0;
      while (true) {
        const chunk = client.read(log, pos, 32768);
        if (chunk.length === 0) break;
        fullLog.push(decode(chunk));
        pos += chunk.length;
      }
      const lines = fullLog.join("").split("\n").filter(Boolean);
      const seen = new Set(lines);
      for (let i = 0; i < rounds; i++) {
        if (!seen.has(`w1:${i}`) || !seen.has(`w2:${i}`)) {
          throw new Error(`missing log line at round ${i} (total ${lines.length})`);
        }
      }

      client.release(mine);
      client.release(log);
      client.release(dir);
      client.disconnect();
      return { events, readSeen, lines: lines.length };
    } finally {
      client.free();
    }
  },

  /** Client 2 in the multi-worker volume test. */
  volumeMultiClient2(
    buffer: SharedArrayBuffer,
    syncBuf: SharedArrayBuffer,
    rounds: number,
  ): void {
    const sync = new Int32Array(syncBuf);
    const client = VolumeHandle.connect(buffer);
    try {
      while (Atomics.load(sync, 0) === 0) Atomics.wait(sync, 0, 0, 100);
      const root = client.root();
      const dir = client.lookup(root, "shared");
      const log = client.lookup(root, "log");

      // Sequence watched by Client 1:
      const a = client.create(dir, "a", false, 2);
      client.write(a, 0, encode("hello-a"), false, 3);
      client.chmod(a, 0o600, 4);
      const b = client.create(dir, "b", false, 5);
      client.write(b, 0, encode("hello-b"), false, 6);
      client.rename(dir, "b", dir, "a", 7);
      client.remove(dir, "a", false, 8);
      client.release(a);
      client.release(b);

      const keep = client.create(dir, "keep", false, 9);
      client.write(keep, 0, encode("visible-from-worker-2"), false, 9);
      client.release(keep);

      // Barrier: start concurrent stress simultaneously with Client 1.
      while (Atomics.load(sync, 1) === 0) Atomics.wait(sync, 1, 0, 100);
      Atomics.store(sync, 2, 1);
      Atomics.notify(sync, 2);

      const mine = client.create(root, "w2", true, 10);
      for (let i = 0; i < rounds; i++) {
        client.write(log, 0, encode(`w2:${i}\n`), true, 200 + i);
        const tmp = client.create(mine, "tmp", false, 200 + i);
        client.write(tmp, 0, encode(`state-w2-${i}\n`), false, 200 + i);
        client.release(tmp);
        client.rename(mine, "tmp", root, "latest", 200 + i);
        const cur = client.lookup(root, "latest");
        const content = decode(client.read(cur, 0, 1024));
        client.release(cur);
        if (!content.startsWith("state-w") || !content.endsWith("\n")) {
          throw new Error(`torn read on latest: ${JSON.stringify(content)}`);
        }
      }

      Atomics.store(sync, 4, 1);
      Atomics.notify(sync, 4);
      while (Atomics.load(sync, 3) === 0) Atomics.wait(sync, 3, 0, 100);

      client.release(mine);
      client.release(log);
      client.release(dir);
      client.disconnect();
    } finally {
      client.free();
    }
  },
};

export type Actions = typeof actions;

const ready = init({ module_or_path: new URL("./wci_images_web_tests_bg.wasm", import.meta.url) });
self.onmessage = async ({ data: { action, input } }) => {
  try {
    await ready;
    const run = actions[action as keyof Actions] as (...input: unknown[]) => unknown;
    const start = performance.now();
    const value = await run(...input);
    self.postMessage({ value, time: performance.now() - start });
  } catch (error) {
    self.postMessage({ error: `${action}: ${(error as Error).stack ?? error}` });
  }
};
self.postMessage({ value: await ready.then(() => "ready"), time: 0 });
