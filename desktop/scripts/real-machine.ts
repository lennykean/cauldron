/**
 * Runs Cauldron's real engine and machine in Node, for looking at the views without VS Code:
 *
 *   node scripts/real-machine.ts [--folder PATH] [--port 23760] [--socket PATH]
 *
 * It prints the address of the workbench that shows them, which `npm run dev` serves. `--socket` is
 * for the command `docker`. The kernel, the emulator, the image store and the engine have to be
 * built (tools/build.sh).
 */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { parseArgs } from 'node:util';
import { Cauldron } from '../../core/web/cauldron.ts';
import { serve } from '../../core/web/daemon.ts';
import { CHANNEL_PATH, CHANNEL_PROTOCOL, MessageConnection, messagePortChannel, serveMessages, webSocketChannel } from '../../extension/api-client/src/index.ts';

interface WebSockets {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, done: (socket: WebSocket) => void): void;
}
const { WebSocketServer } = createRequire(new URL('../../extension/package.json', import.meta.url))('ws') as { WebSocketServer: new (options: object) => WebSockets };

const { values } = parseArgs({
  options: {
    folder: { type: 'string', default: '.cauldron' },
    port: { type: 'string', default: '23760' },
    socket: { type: 'string' },
    views: { type: 'string', default: 'http://cauldron.localhost:5173' },
  },
});

const cauldron = await Cauldron.start({ folder: values.folder, parts: 'machine' });
if (values.socket) console.log(`DOCKER_HOST=${(await serve(cauldron, { socket: values.socket })).url}`);

// Every web page can reach a port of this PC, so only those that know the token get an answer.
const token = randomBytes(16).toString('hex');
const sockets = new WebSocketServer({ noServer: true, handleProtocols: () => CHANNEL_PROTOCOL });
const server = createServer((_, response) => response.writeHead(426).end());
server.on('upgrade', (request, socket, head) => {
  const protocols = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((protocol) => protocol.trim());
  if (request.url !== CHANNEL_PATH || !protocols.includes(`token.${token}`)) return socket.destroy();
  sockets.handleUpgrade(request, socket, head, async (webSocket) => {
    const { port, disconnect } = await cauldron.connect();
    serveMessages(webSocketChannel(webSocket), new MessageConnection(messagePortChannel(port)));
    webSocket.addEventListener('close', disconnect, { once: true });
  });
});
server.listen(Number(values.port), '127.0.0.1', () => {
  const engine = `http://127.0.0.1:${(server.address() as AddressInfo).port}/#${token}`;
  console.log(`${values.views}/?docker=${encodeURIComponent(engine)}#containers`);
});
