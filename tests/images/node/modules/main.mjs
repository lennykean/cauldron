import { readFile } from 'node:fs/promises';
import data from './data.json' with { type: 'json' };
import counter, { count, increase } from './counter.mjs';
import * as old from './old.cjs';

increase();
increase();
console.log(count, counter.name, data.answer, old.default.value, old.value);
const { default: lazy } = await import(`./${'lazy'}.mjs`);
console.log(lazy(), import.meta.filename, import.meta.dirname, typeof require);
console.log((await readFile(new URL('./data.json', import.meta.url), 'utf8')).trim());
await import('./missing.mjs').catch((error) => console.log(error.code));
await import('./broken.mjs').catch((error) => console.log(error.name));
