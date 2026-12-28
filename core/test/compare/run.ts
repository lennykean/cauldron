/**
 * Sends the same requests to the real Docker and to the engine, and compares the answers:
 * `npm run compare`. It only touches what it has created itself.
 *
 * Every difference needs an explanation in differences.ts. Without one, the comparison fails. It
 * also fails if an explanation is not needed any more.
 */

import { randomBytes } from 'node:crypto';
import { finish } from '../../../tools/finish.ts';
import { WebSocketConnection } from '../../../extension/api-client/src/index.ts';
import { dockerSocket, SocketConnection } from '../docker.ts';
import { startServer } from '../server.ts';
import { compare } from './compare.ts';
import { explanations } from './differences.ts';
import { PULLED_IMAGE, record } from './scenario.ts';

const prefix = `cauldron-core-compare-${randomBytes(4).toString('hex')}-`;
const engine = await startServer();
const docker = new SocketConnection(dockerSocket());
const wci = new WebSocketConnection(engine.address, engine.token);
let failed = false;
try {
  const before = await docker.request({ method: 'GET', path: `/v1.45/images/${PULLED_IMAGE}/json` });
  await before.body.cancel();
  if (before.status !== 404) throw new Error(`${PULLED_IMAGE} is already in Docker. The comparison pulls and removes it, so it stops here`);

  const start = Date.now();
  const recordings = await Promise.all([record(docker, prefix), record(wci, prefix)]);
  const { differences, same } = compare(...recordings, prefix);
  const used = new Set<(typeof explanations)[number]>();
  const unexplained = differences.filter((difference) => {
    const found = explanations.find(({ answer, field, docker, wci }) => answer.test(difference.answer) && field.test(difference.field) && (!docker || docker.test(difference.docker)) && (!wci || wci.test(difference.wci)));
    if (found) used.add(found);
    return !found;
  });
  console.log(`${same} fields are the same, ${differences.length - unexplained.length} differences are explained (${((Date.now() - start) / 1000).toFixed(0)} s)`);
  if (process.argv.includes('--all')) {
    for (const explanation of explanations) {
      console.log(`\n${explanation.why}`);
      const fields = differences.filter(({ answer, field }) => explanation.answer.test(answer) && explanation.field.test(field)).map(({ field, docker, wci }) => `  ${field}: Docker ${docker}, wci ${wci}`);
      for (const line of [...new Set(fields)].slice(0, 12)) console.log(line);
    }
  }
  if (unexplained.length > 0) {
    failed = true;
    console.log(`\n${unexplained.length} differences have no explanation:`);
    for (const { answer, field, docker, wci } of unexplained) console.log(`  ${answer} | ${field}: Docker ${docker}, wci ${wci}`);
  }
  for (const explanation of explanations.filter((explanation) => !used.has(explanation))) {
    failed = true;
    console.log(`\nThis explanation is not needed any more: ${explanation.why}`);
  }
} finally {
  await engine.close();
}
await finish(failed ? 1 : 0);
