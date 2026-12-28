import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import type { Cauldron } from '../cauldron.ts';
import { editor } from './editor.ts';

for (const recovered of ['missing', 'older', 'latest']) {
  test(`editor save immediately after confirmation: ${recovered} file`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'editor-'));
    const cauldron = { socket: join(folder, 'socket') } as Cauldron;
    const versions: string[] = [];
    let file: string | undefined;
    const server = createServer(async (request, response) => {
      if (request.method === 'POST') {
        file = request.url;
        versions.push(await text(request));
        response.end();
      } else if (request.url !== file || recovered === 'missing') {
        response.writeHead(404).end();
      } else {
        response.end(versions[recovered === 'older' ? 0 : 1]);
      }
    });
    t.after(async () => {
      await server[Symbol.asyncDispose]();
      rmSync(folder, { recursive: true, force: true });
    });
    server.listen(cauldron.socket);
    await once(server, 'listening');

    const work = editor();
    let confirmed = 0;
    await assert.rejects(work.work(cauldron, () => 0, () => {
      if (++confirmed === 2) throw new Error('end after two saves');
    }), /end after two saves/);
    const findings = await work.check(cauldron, performance.now());
    if (recovered === 'latest') return assert.deepEqual(findings, []);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].kind, 'lost');
    assert.equal(findings[0].wasSafe, true);
  });
}
