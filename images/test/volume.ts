/**
 * Multi-worker Chrome shared volume test: `npm run volume`.
 *
 * One dedicated worker owns the volume in OPFS and sleeps in Atomics.wait between requests.
 * Two client workers concurrently read/write/rename/delete on the same volume, see each other's
 * changes immediately, and verify `watch` events.
 */

import assert from "node:assert/strict";
import { startServer } from "../../server/serve.ts";
import { limitThisScript } from "../../tools/limit.ts";
import { Chrome } from "./lib/chrome.ts";
import { root } from "./lib/images.ts";

limitThisScript({ megabytes: 3000, seconds: 120 });

const rounds = 80;
const server = await startServer({ folder: `${root}/dist/volumes`, port: 0 });
const chrome = await Chrome.start();
try {
  const run = await chrome.open(`${server.origin}/index.html`);
  const result = await run("testMultiWorkerVolume", rounds);

  assert.equal(result.readSeen, "visible-from-worker-2", "Worker 1 did not see Worker 2's file");
  assert.equal(result.lines, rounds * 2, `Expected ${rounds * 2} appended lines, got ${result.lines}`);
  assert.equal(result.summary.nameless, 0, "Nameless files leaked after clients disconnected");

  const expectedKinds = [
    ["Created", "a"],
    ["Written", "a"],
    ["Attributes", "a"],
    ["Created", "b"],
    ["Written", "b"],
    ["MovedFrom", "b"],
    ["MovedTo", "a"],
    ["Removed", "a"],
    ["Created", "keep"],
    ["Written", "keep"],
  ];
  assert.equal(result.events.length, expectedKinds.length, `Unexpected watch event count: ${JSON.stringify(result.events)}`);
  for (let i = 0; i < expectedKinds.length; i++) {
    assert.equal(result.events[i].watch, 1);
    assert.equal(result.events[i].what, expectedKinds[i][0], `Event ${i} kind mismatch`);
    assert.equal(result.events[i].name, expectedKinds[i][1], `Event ${i} name mismatch`);
  }
  const movedFrom = result.events[5];
  const movedTo = result.events[6];
  assert.ok(movedFrom.cookie > 0 && movedFrom.cookie === movedTo.cookie, "Rename cookie mismatch");

  console.log(
    `PASS  Chrome multi-worker shared volume: 2 workers x ${rounds} concurrent rounds (${result.lines} lines), ` +
      `${result.events.length}/${expectedKinds.length} watch events verified, summary=${JSON.stringify(result.summary)}`,
  );
} finally {
  await chrome.close();
  await server.close();
}
