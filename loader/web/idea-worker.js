import { measure, takeApart } from './idea-exceptions.js';
try {
  const binaryen = (await import('/node_modules/binaryen/index.js')).default;
  const apart = {};
  for (const name of ['zlib', 'lua', 'sqlite']) apart[name] = await takeApart(`/build/variants/${name}.idea-anywhere.wasm`);
  postMessage({ done: true, ...await measure(binaryen), apart });
} catch (error) {
  postMessage({ error: String(error?.stack ?? error) });
}
