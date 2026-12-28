// What random.mjs --chrome runs in Chrome.
import { runRandom } from './differential.mjs';
import { fetchModules } from './trial.mjs';

addEventListener('message', async ({ data }) => {
  const modules = await fetchModules();
  const { text } = runRandom(modules, data);
  postMessage(text);
});
