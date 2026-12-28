/**
 * Benchmarks writing and reading back 10,000 small files natively and in Chrome,
 * plus the single-request latency to a shared volume: `npm run bench`.
 */

import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { root } from "./lib/images.ts";

limitThisScript({ megabytes: 3000, seconds: 600 });

const bin = `${root}/dist/wci-images`;
const fileCount = 10_000;
const reqCount = 50_000;
const runs = 3;

type Metrics = Record<string, number>;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

function fmtMs(values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const m = median(sorted);
  return `${m.toFixed(0)} ms (${sorted[0].toFixed(0)}-${sorted.at(-1)!.toFixed(0)})`;
}

function fmtUs(values: number[]): string {
  const sorted = [...values].sort((a, b) => a - b);
  const m = median(sorted);
  return `${m.toFixed(2)} µs (${sorted[0].toFixed(2)}-${sorted.at(-1)!.toFixed(2)})`;
}

const nativeFiles: Metrics[] = [];
const chromeFiles: Metrics[] = [];
const nativeVol: Metrics[] = [];
const chromeVol: Metrics[] = [];

const benchDir = `${root}/cache/bench-native`;
const server = await startServer({ folder: `${root}/dist/volumes`, port: 0 });
const chrome = await Chrome.start();
try {
  const run = await chrome.open(`${server.origin}/index.html`);
  for (let i = 0; i < runs; i++) {
    nativeFiles.push(
      JSON.parse(execFileSync(bin, ["bench-files", `${benchDir}-files`, "--count", String(fileCount)], { encoding: "utf8" })),
    );
    chromeFiles.push(await run("benchSmallFiles", fileCount));

    nativeVol.push(
      JSON.parse(execFileSync(bin, ["bench-volume", `${benchDir}-vol`, "--count", String(reqCount)], { encoding: "utf8" })),
    );
    chromeVol.push(await run("benchVolume", reqCount));
  }
} finally {
  await chrome.close();
  await server.close();
  rmSync(`${benchDir}-files`, { recursive: true, force: true });
  rmSync(`${benchDir}-vol`, { recursive: true, force: true });
}

const bytes = nativeFiles[0].bytes;
console.log(`\n${fileCount.toLocaleString()} small files (${(bytes / 1e6).toFixed(2)} MB across 100 dirs), median of ${runs} runs:\n`);
const row = (...cells: string[]) => console.log(cells.map((c, i) => c.padEnd(i ? 28 : 30)).join(""));
row("Operation", "Native", "Chrome (OPFS)");
for (const [label, key] of [
  ["Write 10,000 files (create+write)", "createMs"],
  ["Sync all (flush to disk)", "syncMs"],
  ["Write + sync total", "writeTotalMs"],
  ["Read back & verify (warm)", "readMs"],
  ["Reopen + read back & verify", "reopenAndReadMs"],
]) {
  row(label, fmtMs(nativeFiles.map((m) => m[key])), fmtMs(chromeFiles.map((m) => m[key])));
}

console.log(`\nShared volume single-request latency (${reqCount.toLocaleString()} requests), median of ${runs} runs:\n`);
row("Request", "Native (threads)", "Chrome (workers, Atomics.wait)");
row("attributes(root)", fmtUs(nativeVol.map((m) => m.attributesUs)), fmtUs(chromeVol.map((m) => m.attributesUs)));
row("read 4 KB", fmtUs(nativeVol.map((m) => m.read4kUs)), fmtUs(chromeVol.map((m) => m.read4kUs)));
