// Writes files until somebody kills it: node test/storage/killed.ts FOLDER IMAGE SEED
// crash.test.ts looks at what is left.
import { writeSync } from 'node:fs';
import { Rig, volume } from './rig.ts';
import { ID, step } from './steps.ts';

const [folder, image, seed] = process.argv.slice(2);
const rig = await Rig.start({ folder, cacheSize: 4 << 20, unwritten: 1 << 20 });
const container = await rig.create(ID, image, [volume('data', '/data')]);
await container.start();
await rig.disk.sync();
writeSync(1, 'synced 0\n');
for (let number = 1; ; number++) {
  // The parent kills this process at any moment, so it has to know what may have happened.
  writeSync(1, `begins ${number}\n`);
  const { path, content } = step(Number(seed), number);
  container.write(path, content);
  // Between two steps, the disk works on its own. Sometimes it gets the time for that.
  if (number % 7 === 0) await new Promise((resolve) => setTimeout(resolve, number % 3));
  if (number % 20 === 0) {
    await rig.disk.sync();
    writeSync(1, `synced ${number}\n`);
  }
}
