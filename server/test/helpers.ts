// Servers and connections for the tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { startServer, type CauldronServer, type ServerOptions } from '../serve.ts';

export const sha256 = (data: string | Uint8Array) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

/**
 * Compares data. Never use `deepEqual` for this: if the two differ, Node prints
 * the differences, which takes gigabytes of memory for a few kilobytes of data.
 */
export function assertSame(actual: Uint8Array, expected: Uint8Array): void {
  const describe = (data: Uint8Array) => `${data.length} bytes, ${sha256(data)}`;
  assert.equal(describe(actual), describe(expected));
}

/** A folder that is gone after the test. */
export async function temporaryFolder(t: TestContext): Promise<string> {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-server-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** A server that is stopped after the test. */
export async function start(t: TestContext, options: ServerOptions = {}): Promise<CauldronServer> {
  const server = await startServer({ port: 0, cache: await temporaryFolder(t), ...options });
  t.after(() => server.close());
  return server;
}

/** An HTTP server on 127.0.0.1. Returns its origin. */
export async function listen(t: TestContext, handle: http.RequestListener): Promise<string> {
  const server = http.createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Sends a request with any headers, which `fetch` does not allow. A `path` goes out as it is, also with `..` in it. */
export function request(
  url: string,
  { method = 'GET', path, headers = {}, body }: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Uint8Array } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const sent = http.request(url, { method, headers, agent: false, ...(path && { path }) }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    sent.on('error', reject);
    sent.end(body);
  });
}
