import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containerTools, type Containers, type NewContainer } from '../src/containers.ts';

const { signal } = new AbortController();

class FakeContainers implements Containers {
  readonly said: unknown[] = [];
  readonly made: NewContainer[] = [];
  answer: string | undefined;

  list = async () => [
    { name: 'shop-dev', image: 'node:24', status: 'Up 3 minutes', ports: [], isHere: true },
    { name: 'shop-db', image: 'postgres:18', status: 'Up 2 minutes', ports: ['5432/tcp'], isHere: false },
  ];
  logs = async (name: string, lines: number) => `${name} ${lines}\n`;
  async run(name: string, command: string, onOutput: (text: string) => void): Promise<number> {
    this.#ask();
    onOutput(command === 'long' ? 'x'.repeat(100_000) : `${name}: ${command}`);
    return 3;
  }
  async change(...change: [string, string, AbortSignal]): Promise<void> {
    this.#ask();
    this.said.push(change.slice(0, 2));
  }
  async create(container: NewContainer): Promise<{ name: string; address: string }> {
    this.#ask();
    this.made.push(container);
    return { name: `shop-${container.name}`, address: 'Others reach it as redis.' };
  }
  #ask(): void {
    if (this.answer) throw new Error(this.answer);
  }
}

test('an agent works with the containers of its project', async () => {
  const containers = new FakeContainers();
  const tools = containerTools(containers);
  const call = async (name: string, input: Record<string, unknown> = {}) => String(await tools.find((tool) => tool.name === name)!.call(input, signal));

  assert.equal(await call('list_containers'), 'shop-dev (you are in this one): node:24, Up 3 minutes\nshop-db: postgres:18, Up 2 minutes, 5432/tcp');
  assert.equal(await call('read_logs', { container: 'shop-db', lines: 5 }), 'shop-db 5\n');
  assert.equal(await call('run_in_container', { container: 'shop-db', command: 'psql' }), 'shop-db: psql\nExit code 3');
  const long = await call('run_in_container', { container: 'shop-db', command: 'long' });
  assert.ok(long.length < 31_000 && /characters are missing here/.test(long), 'a model cannot read everything');
  assert.equal(await call('change_container', { container: 'shop-db', action: 'stop' }), 'shop-db is stopped.');
  await assert.rejects(call('change_container', { container: 'shop-db', action: 'toString' }), /There is no action toString/);
  assert.equal(await call('make_container', { image: 'redis:8', name: 'redis', env: { PORT: 1 } }), 'shop-redis runs. Others reach it as redis.');
  assert.deepEqual(containers.made, [{ image: 'redis:8', name: 'redis', env: { PORT: '1' } }]);
  await assert.rejects(call('make_container', { image: 'redis:8', name: '../x' }), /A name has small letters/);

  containers.answer = 'The person said no: do not stop shop-db.';
  await assert.rejects(call('change_container', { container: 'shop-db', action: 'stop' }), /The person said no/);
  assert.deepEqual(containers.said, [['shop-db', 'stop']]);
});
