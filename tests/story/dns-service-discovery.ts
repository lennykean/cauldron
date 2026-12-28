// Service discovery without cauldron-bridge stays quiet when the client falls back to the plain
// host name (for any service prefix), and warns when it does not (including `_http._tcp.`).
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/dns-service-discovery.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({
  options: { out: { type: 'string', default: join(cacheFolder, 'story', 'dns-service-discovery') } },
});
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let code = 0;

try {
  const engine = await engineOf(page);
  say('the page can be used');

  await start(engine, 'probe', { Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'] });
  say('probe container running');

  // Turn the bridge off so DNS goes through NameServer.#withoutBridge.
  await engine.cauldron.network.useBridge(null);
  await until('bridge off', async () => (await engine.cauldron.network.inspect()).bridge === null, 15_000);
  say('bridge is off');

  // 1. Optional service discovery with fallback stays quiet for any prefix, not only `_http._tcp.`.
  await run(engine, 'probe', 'nslookup -type=srv _caldavs._tcp.calendar.example.com 2>&1 || true; nslookup calendar.example.com >/dev/null');
  await run(engine, 'probe', 'nslookup -type=srv _http._tcp.deb.debian.org 2>&1 || true; nslookup deb.debian.org >/dev/null');
  await sleep(1200);
  const afterFallback = (await engine.cauldron.network.inspect()).refused;
  if (afterFallback.length !== 0) {
    throw new Error(`Expected no refusals after fallback lookups, got: ${JSON.stringify(afterFallback)}`);
  }
  const earlyToasts = await page.$$eval('.notification-toast', (all) => all.map((el) => (el as HTMLElement).innerText.replace(/\s+/g, ' ')));
  if (earlyToasts.some((text) => text.includes('cauldron-bridge'))) {
    throw new Error(`Unexpected bridge warning toast after fallback lookups: ${earlyToasts.join(' | ')}`);
  }
  say('fallback lookups stayed quiet (no refusals, no warning toast)');

  // 2. SRV-only lookups with no fallback warn, including `_http._tcp.` and `_mongodb._tcp.`.
  await run(engine, 'probe', 'nslookup -type=srv _http._tcp.srv-only.example.com 2>&1 || true');
  await run(engine, 'probe', 'nslookup -type=srv _mongodb._tcp.cluster0.example.mongodb.net 2>&1 || true');
  const refusedHosts = await until(
    'refusals for SRV-only lookups',
    async () => {
      const hosts = (await engine.cauldron.network.inspect()).refused.map(({ host }) => host);
      return hosts.includes('srv-only.example.com') && hosts.includes('cluster0.example.mongodb.net') ? hosts : false;
    },
    10_000,
  );
  say(`refused hosts reported: ${refusedHosts.join(', ')}`);

  const toast = await until(
    'bridge warning toast in the page',
    async () => {
      const toasts = await page.$$eval('.notification-toast', (all) => all.map((el) => (el as HTMLElement).innerText.replace(/\s+/g, ' ')));
      return toasts.find((text) => text.includes('srv-only.example.com') || text.includes('cluster0.example.mongodb.net'));
    },
    10_000,
  );
  say(`page toast: ${toast}`);
  await page.screenshot({ path: join(options.out, 'a21-warning.png') });
  say('all checks passed');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
} finally {
  await Promise.race([editor.close(), sleep(20_000)]);
}
process.exit(code);
