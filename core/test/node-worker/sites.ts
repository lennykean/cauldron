// Sites with https on this PC, for a page that shall take them for sites of the internet.

import { createHash, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

const certs: Record<string, { cert: string; key: string }> = createRequire(import.meta.url)('../../../node/tests/tls-certificates.cjs');

/** The certificates are for this name. */
export const SITE = 'site.example.com';

export interface Sites {
  /** Of a site with a good certificate, one with an expired one, and one with that of another name. */
  ports: [good: number, expired: number, wrong: number];
  /** The requests that came to one of the last two. */
  hits: string[];
  /** With these, Chrome finds them and trusts the first one. */
  flags: string[];
  close(): void;
}

export async function startSites(): Promise<Sites> {
  const hits: string[] = [];
  const servers = (['good', 'expired', 'wrong'] as const).map((name) =>
    createServer(certs[name]!, (request, response) => {
      if (name !== 'good') hits.push(`${name}: ${request.method} ${request.url}`);
      let size = 0;
      request.on('data', (data: Buffer) => (size += data.length));
      request.on('end', () => {
        response.writeHead(200, { 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' });
        response.end(`${name} ${request.method} ${request.url} ${size}`);
      });
    }).listen(0, '127.0.0.1'));
  await Promise.all(servers.map((server) => once(server, 'listening')));
  const ports = servers.map((server) => (server.address() as AddressInfo).port) as Sites['ports'];
  const key = createHash('sha256').update(createPublicKey(certs.good!.cert).export({ type: 'spki', format: 'der' })).digest('base64');
  return {
    ports,
    hits,
    flags: [
      `--host-resolver-rules=MAP ${SITE} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${key}`,
      `--ip-address-space-overrides=${ports.map((port) => `127.0.0.1:${port}=public`).join(',')}`,
    ],
    close: () => servers.forEach((server) => { server.closeAllConnections(); server.close(); }),
  };
}
