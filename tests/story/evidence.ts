// Keeps what one needs to find out why a step has failed, because all of it is gone when the browser ends.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from '../../editor/tests/harness.mjs';
import { run, type Engine } from './containers.ts';

/**
 * Runs in each container, once for each of its users, because nobody may look into the processes of others.
 * For each thread: its number, name and state, its CPU time in ticks, and the call that it is in, with the
 * arguments. Then the open files of the process.
 */
const PROCESSES = `
for process in /proc/[0-9]*; do
  [ -O $process ] || continue
  echo "\${process#/proc/}  $(tr '\\0' ' ' < $process/cmdline)"
  for thread in $process/task/*; do echo "    $(cut -d' ' -f1-3,14,15 $thread/stat)  $(cat $thread/syscall 2>&1)"; done
  ls -l $process/fd 2>&1 | sed -n 's/^.* \\([0-9]* -> \\)/        \\1/p'
done`;
/** Data that is there while its reader sleeps is in the column `rx_queue`. */
const SOCKETS = 'tail -n +1 /proc/net/tcp /proc/net/tcp6 /proc/net/unix /proc/locks 2>&1';

/**
 * Writes the state of all containers to a folder: their logs and settings, and twice what their threads
 * and connections do. So one sees what goes on, what stands still, and who waits for whom.
 *
 * Something that hangs may not answer these questions either. So each has a time limit, and the file has
 * the reason instead of the answer.
 */
export async function keepEvidence(engine: Engine, folder: string): Promise<void> {
  mkdirSync(folder, { recursive: true });
  const { docker, cauldron } = engine;
  const keep = async (file: string, question: () => Promise<string>) => {
    const answer = await Promise.race([question(), sleep(10_000).then(() => 'There was no answer within 10 s')]).catch(String);
    writeFileSync(join(folder, file), answer);
  };
  const containers = (await docker.containers.list({ all: true })).map(({ Id, Names, State }) => ({
    id: Id, name: Names?.[0]?.slice(1) ?? Id.slice(0, 12), runs: State === 'running',
  }));
  const running = containers.filter(({ runs }) => runs);
  const logOf = async (id: string) => {
    const decoder = new TextDecoder();
    let text = '';
    for await (const { data } of await docker.containers.logs(id, { timestamps: true })) text += decoder.decode(data, { stream: true });
    return text;
  };
  const json = (value: unknown) => JSON.stringify(value, null, 2);

  // First what needs no new process, because that could be what hangs.
  await Promise.all([
    keep('machine-1.json', async () => json(await cauldron.machine())),
    ...containers.flatMap(({ id, name }) => [
      keep(`${name}.log`, () => logOf(id)),
      keep(`${name}.json`, async () => json(await docker.containers.inspect(id))),
    ]),
    ...running.map(({ id, name }) =>
      keep(`${name}.top.txt`, async () => (await docker.containers.top(id)).Processes.map((columns) => columns.join('  ')).join('\n')),
    ),
  ]);
  for (const time of [1, 2]) {
    await Promise.all(
      running.flatMap(({ id, name }) => [
        keep(`${name}.sockets-${time}.txt`, () => run(engine, id, SOCKETS)),
        keep(`${name}.threads-${time}.txt`, async () => {
          const users = new Set((await docker.containers.top(id)).Processes.map(([user]) => user));
          return (await Promise.all([...users].map((user) => run(engine, id, PROCESSES, user)))).join('');
        }),
      ]),
    );
    await sleep(2000);
  }
  await keep('machine-2.json', async () => json(await cauldron.machine()));

  // A worker that has missed its signal goes on with the next message, whatever that is about. Then these logs
  // are longer, and the page looks different.
  await keep('nudge.txt', async () => (await docker.volumes.create({ Name: 'nudge' })).Name);
  await sleep(10_000);
  await Promise.all(running.map(({ id, name }) => keep(`${name}.later.log`, () => logOf(id))));
}
