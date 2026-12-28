// Packs in the browser's Cache Storage, each one under an address: `packs/CACHE/NAME`, next to this script.
import type { OpenPackFolder } from './packs.ts';

const NAME = 'cauldron-packs';
/** When packs were used. It is no name of a pack: those begin with a digest. */
const USED = 'used';

/** Cache Storage does not take the addresses of extensions. This one does not exist, and nobody asks for it. */
const HOME = location.protocol.startsWith('http') ? location.href : 'https://packs.invalid/';

export const openPackFolder: OpenPackFolder = async (build, place = '') => {
  const prefix = `${NAME}:${place}:`;
  const others = (await caches.keys()).filter((name) => name.startsWith(prefix) && name !== prefix + build);
  await Promise.all(others.map((name) => caches.delete(name)));
  const cache = await caches.open(prefix + build);
  const addressOf = (name: string) => new URL(`packs/${encodeURIComponent(prefix + build)}/${name}`, HOME).href;
  /**
   * By name. Writing a pack again would cost its machine code, so this is an entry of its own. It is read each time,
   * because other pages write to it too. Without it, only the times are lost.
   */
  const readUsed = async (): Promise<Record<string, number>> => {
    try {
      return (await (await cache.match(addressOf(USED)))?.json()) ?? {};
    } catch {
      return {};
    }
  };
  const headersOfPacks = async () => {
    const headers = (await cache.matchAll()).map(({ headers }) => headers);
    return headers.filter((headers) => ![null, USED].includes(headers.get('x-name')));
  };
  return {
    async list() {
      const used = await readUsed();
      return (await headersOfPacks()).map((headers) => {
        const name = headers.get('x-name')!;
        return { name, bytes: Number(headers.get('content-length')), used: Math.max(used[name] ?? 0, Number(headers.get('x-made'))) };
      });
    },
    async markUsed(names) {
      const now = Date.now();
      const used = { ...(await readUsed()), ...Object.fromEntries(names.map((name) => [name, now])) };
      const left = new Set((await headersOfPacks()).map((headers) => headers.get('x-name')));
      const entry = Object.fromEntries(Object.entries(used).filter(([name]) => left.has(name)));
      // A page of an older version takes everything here for a pack, and stumbles over one without a name.
      await cache.put(addressOf(USED), Response.json(entry, { headers: { 'x-name': USED } }));
    },
    async load(name) {
      const address = addressOf(name);
      if (await isServed()) return WebAssembly.compileStreaming(fetch(address));
      const response = await cache.match(address);
      if (!response) throw new Error(`There is no pack ${name}`);
      return WebAssembly.compile(await response.arrayBuffer());
    },
    async save(name, bytes) {
      const address = addressOf(name);
      await cache.put(address, new Response(bytes, {
        headers: { 'content-type': 'application/wasm', 'content-length': String(bytes.length), 'x-name': name, 'x-made': String(Date.now()) },
      }));
      // Chrome only puts machine code next to an answer that knows its own address, and one that was fetched does.
      if (await isServed()) await cache.put(address, await fetch(address));
      return true;
    },
    delete: async (name) => void (await cache.delete(addressOf(name))),
  };
};

let hasService = false;

/** Whether the service worker answers what this worker fetches. On the first visit, it takes a moment until it does. */
async function isServed(): Promise<boolean> {
  if (!hasService && HOME === location.href) {
    const answer = await fetch(new URL('packs-service.js', HOME)).catch(() => null);
    hasService = answer?.headers.has('x-packs') ?? false;
  }
  return hasService;
}
