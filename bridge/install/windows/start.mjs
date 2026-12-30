// Run the actual payload on Windows, where the loader rebases the executable.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { embeddedBridge } from './pe.mjs';

const origin = 'https://example.com';
const token = randomBytes(16).toString('hex');

function upgrade(port, signal) {
  return new Promise((resolve, reject) => {
    const request = get({
      host: '127.0.0.1', port, signal,
      headers: {
        Origin: origin, Authorization: `Bearer ${token}`,
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': 13,
      },
    });
    request.on('error', reject);
    request.on('response', response => {
      response.destroy();
      reject(new Error(`WebSocket upgrade failed with HTTP ${response.statusCode}`));
    });
    request.on('upgrade', (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
  });
}

async function checkStart(file) {
  const signal = AbortSignal.timeout(30_000);
  const child = spawn(file, ['--origin', origin, '--port', '0', '--until-eof'], {
    env: { ...process.env, CAULDRON_BRIDGE_TOKEN: token }, windowsHide: true,
  });
  // Wait for cleanup even on launch failure. Only the spawn waiter should reject.
  const closed = new Promise(resolve => child.once('close', resolve));
  signal.addEventListener('abort', () => child.kill(), { once: true });
  try {
    await once(child, 'spawn');
    let port;
    for await (const line of createInterface({ input: child.stderr })) {
      console.log(line);
      port = /^Listening on ws:\/\/127\.0\.0\.1:(\d+)\/$/.exec(line)?.[1];
      if (port) break;
    }
    signal.throwIfAborted();
    assert.ok(port, 'bridge exited before listening');
    assert.equal(await upgrade(port, signal), 101);
    child.stdin.end();
    const code = await closed;
    signal.throwIfAborted();
    assert.equal(code, 0, 'bridge did not exit cleanly on EOF');
  } finally {
    child.kill();
    await closed;
  }
}

const directory = mkdtempSync(join(tmpdir(), 'cauldron-bridge-'));
try {
  const file = join(directory, 'cauldron-bridge.exe');
  writeFileSync(file, embeddedBridge(readFileSync(process.argv[2])));
  const version = execFileSync(file, ['--version'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  assert.match(version, /^cauldron-bridge \d+\.\d+\.\d+/);
  await checkStart(file);
  console.log('Windows bridge started, accepted a WebSocket and stopped.');
} finally {
  rmSync(directory, { recursive: true, maxRetries: 3 });
}
