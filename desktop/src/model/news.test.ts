import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerSummary, Environment, EnvironmentContainer } from '@cauldron/api-client';
import type { Project } from './items.ts';
import { newsOf } from './news.ts';

const row = (name: string, more: Partial<EnvironmentContainer>): EnvironmentContainer => ({ name, service: name, isEnvironment: false, image: null, dockerfile: `${name}/Dockerfile`, unusedDockerfile: null, container: null, state: 'working', text: 'step 1 of 2: npm ci', since: 0, ...more });
const running = { Id: 'a', Names: ['/shop-api-1'], State: 'running', Status: 'Up 2 seconds' } as unknown as ContainerSummary;

function shop(rows: EnvironmentContainer[], more: Partial<Environment> = {}, container?: ContainerSummary): Project {
  const environment = { name: 'shop', containers: rows, took: null, operation: { ended: null }, ...more } as unknown as Environment;
  return { name: 'shop', environment, items: rows.map((plan) => ({ id: plan.name, name: plan.name, project: 'shop', plan, container })) };
}

test('says what matters, and not each step', () => {
  const first = shop([row('api', {})]);
  assert.deepEqual(newsOf(first, first), []);
  assert.deepEqual(newsOf(first, shop([row('api', { text: 'step 2 of 2: COPY . .', line: 'added 214 packages' })])), []);
  const built = shop([row('api', { state: 'waiting', text: 'waits for db', line: 'Built in 18 s, 214 MB.' })]);
  assert.deepEqual(newsOf(first, built), ['api is built.']);
  assert.deepEqual(newsOf(built, built), []);
  const ready = shop([row('api', { state: 'running', text: 'runs' })], { operation: { ended: 32_000 } as Environment['operation'], took: 32_100 }, running);
  assert.deepEqual(newsOf(built, ready), ['shop is running, after 32 seconds.']);
});

test('says at once what is missing, and what has failed', () => {
  const nothing = shop([]);
  const missing = { text: 'compose.yaml needs .env', range: null, output: [], missing: { file: '.env', example: null } };
  assert.deepEqual(newsOf(nothing, shop([row('api', { problem: missing }), row('web', { problem: missing })])), ['shop needs .env.']);
  const failed = shop([row('api', { state: 'failed', text: 'step 4 of 5 failed: pip install' })], { operation: { ended: 9000, code: 1 } as Environment['operation'] });
  assert.deepEqual(newsOf(shop([row('api', {})]), failed), ['api failed: step 4 of 5 failed: pip install.']);
});
