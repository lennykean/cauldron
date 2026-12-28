// Takes the place of Docker Hub for the extension in Chrome, and gives it what the project's own mirror has. The
// engine asks for the usual names. Only Chrome has been told that they are on this PC, so the extension needs no
// setting for tests, and no way to the PC's own ports.

import https from 'node:https';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { ensureTestCert, type Site } from '../../scry/test/local-sites.ts';

export interface DockerHub {
  /** For `chromeArguments`. */
  sites: Site[];
  /** Fails if nobody has asked it for an image, because then they came from somewhere else. */
  close(): Promise<void>;
}

/** Without a mirror, there are no sites, and Chrome asks the real Docker Hub. */
export async function startDockerHub(mirror = process.env.CAULDRON_MIRROR): Promise<DockerHub> {
  if (!mirror) return { sites: [], close: async () => {} };
  const { key, cert } = ensureTestCert();
  let images = 0;
  const server = https.createServer({ key, cert }, (request, response) => {
    // The engine gets a token before it asks for anything. The mirror needs none.
    if (request.headers.host === 'auth.docker.io') return void response.setHeader('content-type', 'application/json').end('{"token":"test"}');
    if (request.url!.includes('/manifests/')) images++;
    passOn(mirror, request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return {
    sites: ['registry-1.docker.io', 'auth.docker.io'].map((name) => ({ name, port })),
    async close() {
      server.close();
      server.closeAllConnections();
      if (!images) throw new Error('Nobody has asked the stand-in for Docker Hub for an image');
    },
  };
}

function passOn(mirror: string, { method, url, headers }: IncomingMessage, response: ServerResponse): void {
  const { accept, range } = headers;
  const request = http.request(`http://${mirror}${url}`, { method, headers: { ...(accept && { accept }), ...(range && { range }) } }, (answer) => {
    response.writeHead(answer.statusCode!, answer.headers);
    answer.pipe(response);
  });
  request.on('error', (error) => response.headersSent ? response.destroy(error) : response.writeHead(502).end(error.message));
  response.on('close', () => request.destroy());
  request.end();
}
