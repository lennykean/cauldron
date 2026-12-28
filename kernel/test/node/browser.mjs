// Lets the scripts of web/ read their files in Node. Import this first.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const fetchFromNetwork = globalThis.fetch;

/** Files next to the scripts have file: addresses here. */
globalThis.fetch = async (url, options) => {
  const address = String(url);
  if (!address.startsWith('file:')) return fetchFromNetwork(url, options);
  const type = address.endsWith('.wasm') ? 'application/wasm' : 'text/plain';
  return new Response(await readFile(fileURLToPath(address)), { headers: { 'content-type': type } });
};
