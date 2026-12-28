// Servers as an extension writes them for Node. container.test.ts gives this to the bundler.
import { once } from 'node:events';
import net from 'node:net';

export { setHost } from '../src/index.ts';

/** Returns what it hears in capitals. `heard` has a line for each connection that has ended. */
export async function shout(place: string | number) {
  const heard: number[] = [];
  const errors: string[] = [];
  const server = net.createServer((socket) => {
    let length = 0;
    socket.on('data', (data: Buffer) => {
      length += data.length;
      if (!socket.write(data.toString().toUpperCase())) {
        socket.pause();
        socket.once('drain', () => socket.resume());
      }
    });
    socket.on('end', () => {
      heard.push(length);
      socket.end();
    });
    socket.on('error', (error: NodeJS.ErrnoException) => errors.push(error.code ?? error.message));
  });
  server.listen(place);
  await once(server, 'listening');
  return { server, heard, errors, closed: once(server, 'close') };
}

/** The code of the error. */
export async function fail(place: string | number): Promise<string | undefined> {
  const [error] = (await once(net.createServer().listen(place), 'error')) as [NodeJS.ErrnoException];
  return error.code;
}
