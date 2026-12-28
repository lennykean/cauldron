// Pulls and removes images until somebody kills it. For images.test.ts.
import { openImageStore } from '../../src/images.ts';

const [folder, host] = process.argv.slice(2);
const store = await openImageStore({ folder });
console.log('ready');

async function busy(name: string): Promise<void> {
  while (true) {
    const { id } = await store.pull({ name: `${host}/${name}:1`, platforms: [], login: null }, () => {});
    await store.tag(id, `docker.io/library/${name}:mine`);
    console.log(`pulled ${name}`);
    // The test wants to find this one.
    if (name !== 'a' && Math.random() < 0.7) await store.remove(id);
  }
}

await Promise.all(['a', 'b', 'c'].map(busy));
