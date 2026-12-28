// node --test tools/test/finish.test.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const tools = join(import.meta.dirname, '..');
const runner = 'core/test/machine/run.ts';

for (const status of [0, 1]) {
  test(`machine results reach a slow reader before exit ${status} even with a live timer`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'finish-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    mkdirSync(join(folder, 'core/test/machine'), { recursive: true });
    mkdirSync(join(folder, 'tools'));
    copyFileSync(join(tools, 'finish.ts'), join(folder, 'tools/finish.ts'));
    copyFileSync(join(tools, '..', runner), join(folder, runner));
    writeFileSync(join(folder, 'core/test/machine/play.ts'), `
      export function play() {
        setInterval(() => {}, 60_000);
        console.error('d'.repeat(524288));
        return [{ name: 'x'.repeat(524288), milliseconds: 1, error: ${status} ? 'last result' : undefined }];
      }`);
    const child = spawn(process.execPath, [runner], { cwd: folder, timeout: 10_000 });
    const ended = once(child, 'close');
    // Read neither pipe until the runner has started printing its last result.
    await once(child.stdout, 'readable');
    await wait(100);
    const [out, err, [code]] = await Promise.all([text(child.stdout), text(child.stderr), ended]);
    assert.equal(code, status);
    const expected = `${status ? '✖' : '✔'} ${'x'.repeat(524288)} (1 ms)\n${status ? '    last result\n' : ''}`;
    assert.equal(out.length, expected.length);
    assert.ok(out === expected);
    assert.ok(err === 'd'.repeat(524288) + '\n');
  });
}

for (const stream of ['stdout', 'stderr']) {
  test(`a broken ${stream} fails a successful run and preserves a failure`, () => {
    for (const code of [0, 37]) {
      const script = `
        import { finish } from './finish.ts';
        process.${stream}.destroy(new Error('pipe closed'));
        await finish(${code});`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: tools, timeout: 10_000, encoding: 'utf8' });
      assert.equal(result.status, code || 1, result.stderr);
      if (stream === 'stdout') assert.match(result.stderr, /Could not write test output: pipe closed/);
    }
  });
}
