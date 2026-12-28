/**
 * Copies the client's tests from the extension, and changes only how they connect:
 * `npm run copy-client-tests`. Every change is listed here. With `--check`, it only looks whether
 * the copies are up to date.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const from = join(import.meta.dirname, '../../extension/api-client/test');
const to = join(import.meta.dirname, '../test/client');

const client = "'../../../extension/api-client/src/index.ts'";

/** Pairs of the original text and its replacement. Each text must be there exactly once. */
const changes: Record<string, [string, string][]> = {
  'formats.test.ts': [["'../src/index.ts'", client]],
  'docker.test.ts': [
    ["import { DockerConnection, startProxy, type Proxy } from '@cauldron/dev-proxy';\n", "import { connect, connections, startServer } from '#connect';\n"],
    ["'@cauldron/test-support'", "'./support.ts'"],
    [
      "import { ApiError, DockerClient, MessageConnection, messagePortChannel, PullTracker, serveMessages, WebSocketConnection, type Connection, type DockerEvent } from '../src/index.ts';",
      `import { ApiError, DockerClient, PullTracker, WebSocketConnection, type Connection, type DockerEvent } from ${client};`,
    ],
    [
      `let proxy: Proxy;
before(async () => (proxy = await startProxy({ docker: new DockerConnection() })));
after(() => proxy.close());

const ports: MessagePort[] = [];
after(() => ports.forEach((port) => port.close()));

/** How the panel connects today. */
const throughProxy = () => new WebSocketConnection(proxy.address, proxy.token);

/** How it will connect to wci, with the real Docker standing in for wci. */
const throughMessagePort = () => {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1);
  serveMessages(messagePortChannel(port1), new DockerConnection());
  return new MessageConnection(messagePortChannel(port2));
};

for (const [name, connect] of Object.entries({ 'through the proxy': throughProxy, 'through a MessagePort': throughMessagePort })) {`,
      'for (const [name, connect] of Object.entries(connections)) {',
    ],
    ['  const docker = new DockerClient(throughProxy());', '  const docker = new DockerClient(connect());'],
    // A MessagePort has no address and no token, so this one only runs over a WebSocket.
    ["test('a connection to the proxy recovers when the proxy comes back', async () => {", "test('a connection to the proxy recovers when the proxy comes back', { skip: !startServer }, async () => {"],
    ['  const first = await startProxy({ docker: new DockerConnection() });', '  const first = await startServer!();'],
    ['await startProxy({ docker: new DockerConnection(), port:', 'await startServer!({ port:'],
  ],
};

const onlyCheck = process.argv.includes('--check');
for (const [name, pairs] of Object.entries(changes)) {
  let text = readFileSync(join(from, name), 'utf8');
  for (const [original, replacement] of pairs) {
    if (text.split(original).length !== 2) {
      console.error(`${name} in the extension has changed. This is not in it exactly once any more:\n${original}`);
      process.exit(1);
    }
    text = text.replace(original, () => replacement);
  }
  text = `// A copy from extension/api-client/test, made by scripts/copy-client-tests.ts. Do not change it here.\n\n${text}`;
  const target = join(to, name);
  if (!onlyCheck) writeFileSync(target, text);
  else if (readFileSync(target, 'utf8') !== text) {
    console.error(`${name} is not up to date. Run: npm run copy-client-tests`);
    process.exit(1);
  }
}
console.log(onlyCheck ? 'The copies of the client tests are up to date.' : 'Copied the client tests.');
