// Looking at the memory must not stop the program that asks: it is the server of the page, too.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { footprint } from './memory.ts';

test('a tool that hangs does not stop anything else', async (context) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-footprint-'));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const name of ['footprint', 'ps']) {
    writeFileSync(join(folder, name), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(folder, name), 0o755);
  }
  const path = process.env.PATH;
  process.env.PATH = `${folder}${delimiter}${path}`;
  context.after(() => (process.env.PATH = path));
  let ticks = 0;
  const timer = setInterval(() => ticks++, 20);
  const began = performance.now();
  assert.equal(await footprint(process.pid, 1), 0);
  clearInterval(timer);
  assert.ok(performance.now() - began < 10_000);
  assert.ok(ticks > 10, `the program has only gone on ${ticks} times`);
});
