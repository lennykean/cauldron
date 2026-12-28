// A connection to the real Docker that a test can cut. This is how the tests "stop" Docker,
// because the real one on this PC has to keep running.

import { rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dockerHost } from '@cauldron/dev-proxy';
import { prefix } from './docker.ts';

const windows = process.platform === 'win32';
// The path of a socket file can only have about 100 characters, so it is not in this folder.
const path = windows ? `//./pipe/${prefix}relay` : join(tmpdir(), `${prefix}relay`);

export class Relay {
  /** For the proxy, in the format of `DOCKER_HOST`. */
  readonly host = `${windows ? 'npipe' : 'unix'}://${path}`;
  readonly #sockets = new Set<Socket>();
  #server: Server | undefined;

  async start(docker = dockerHost().replace(/^\w+:\/\//, '')): Promise<void> {
    this.#server = createServer((client) => {
      const upstream = connect(docker);
      // With no reader left, even an attached terminal must let go of its connection.
      client.on('close', () => upstream.destroy());
      for (const [socket, other] of [[client, upstream], [upstream, client]] as const) {
        this.#sockets.add(socket);
        // Docker can close while a large reply is still on its way to the proxy.
        // Let the other socket finish its writes unless this one failed.
        socket.pipe(other);
        socket.on('error', () => other.destroy());
        socket.on('close', () => this.#sockets.delete(socket));
      }
    });
    await new Promise<void>((resolve, reject) => this.#server!.on('error', reject).listen(path, resolve));
  }

  async stop(): Promise<void> {
    const closed = new Promise((resolve) => this.#server!.close(resolve));
    for (const socket of this.#sockets) socket.destroy();
    await closed;
    if (!windows) await rm(path, { force: true });
  }
}
