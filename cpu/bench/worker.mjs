// What run.mjs --chrome runs in Chrome.
import { fetchModules } from '../test/translate/trial.mjs';
import { measure } from './measure.mjs';

addEventListener('message', async ({ data }) => {
  const elf = await (await fetch('/cpu/dist/trial/bench/programs.elf')).arrayBuffer();
  postMessage(measure(await fetchModules(), new Uint8Array(elf), data));
});
