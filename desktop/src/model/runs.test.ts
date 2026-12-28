import { CauldronClient, jsonResponse, type RunOrder } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromCommand } from './run-options.ts';
import { orderOf } from './run-plan.ts';
import { retryRun } from './runs.ts';

test('Try Again keeps the requested platform, unanswered variables and restart choice', async () => {
  const name = 'web';
  const settings = { Image: 'busybox:1.36.1-uclibc', Cmd: ['sleep', '1000'], Tty: true, OpenStdin: true };
  const command = (text: string) => orderOf({ options: fromCommand(text), isCommand: true, asks: [] });
  const orders: RunOrder[] = [
    { name, settings },
    { name, settings, platform: 'linux/s390x' },
    command('docker run --name web -d nginx'),
    command('docker run --name web -d --restart=always nginx'),
    { name, settings, asks: ['APP_MODE'], comesBack: true },
  ];
  for (const order of orders) {
    const requests: unknown[] = [];
    const { runs } = new CauldronClient({
      async request({ method, path, body }) {
        if (method === 'GET') {
          assert.equal(path, '/cauldron/v1/runs?stream=1');
          const { name, asks: lacks, ...choice } = order;
          const failed = { row: { name, state: 'failed', lacks }, ...choice };
          return jsonResponse(200, { runs: [failed], endings: [], asked: {}, comingBack: [] });
        }
        requests.push([method, path, JSON.parse(body!)]);
        return jsonResponse(204, {});
      },
    });
    for await (const state of await runs.follow()) await retryRun(runs, state.runs[0]!);
    assert.deepEqual(requests, [
      ['POST', '/cauldron/v1/runs/cancel', { name }],
      ['POST', '/cauldron/v1/runs/start', order],
    ]);
  }
});
