// A registry of npm on this PC that has one package: Claude Code, as registry.sh has put it together.
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { mainTree } from '../src/paths.ts';

const ARCHIVE = join(mainTree, '.cache/story-agent', process.env.STORY_AGENT ?? '', 'claude.tgz');
const REAL = 'https://registry.npmjs.org/';

/** Everything that the page wants from npm comes from this PC. Returns what it has asked for. */
export async function useOwnNpm(page: Page): Promise<string[]> {
  const digest = createHash('sha512');
  for await (const chunk of createReadStream(ARCHIVE)) digest.update(chunk);
  const about = { version: '2.1.358', dist: { tarball: `${REAL}claude.tgz`, integrity: `sha512-${digest.digest('base64')}` } };
  const server = createServer(({ url }, response) => {
    const headers = { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' };
    if (url === '/claude.tgz') createReadStream(ARCHIVE).pipe(response.writeHead(200, { ...headers, 'content-length': statSync(ARCHIVE).size }));
    else response.writeHead(200, headers).end(JSON.stringify(about));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  const own = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const asked: string[] = [];
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const isNpm = request.url().startsWith(REAL);
    if (isNpm) asked.push(request.url().slice(REAL.length));
    void request.continue(isNpm ? { url: request.url().replace(REAL, own) } : {});
  });
  return asked;
}
