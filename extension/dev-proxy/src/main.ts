// npm run proxy [-- --port 23750]

import { parseArgs } from 'node:util';
import { ConnectionError, DockerClient } from '@cauldron/api-client';
import { DockerConnection, dockerHost } from './docker.ts';
import { LABEL_FILTER } from './label.ts';
import { startProxy } from './server.ts';

const DEFAULT_PORT = '23750';

const { values } = parseArgs({ options: { port: { type: 'string', default: DEFAULT_PORT } } });

try {
  const docker = new DockerConnection();
  const { address, token } = await startProxy({ docker, port: Number(values.port) });
  console.log(`The development proxy is running. Paste this address into the panel:

  ${address}/#${token}

The part after # is the access token. It changes each time the proxy starts.
Only containers, volumes and networks with the label ${LABEL_FILTER} are visible.
Press Ctrl+C to stop.
`);
  const { Version } = await new DockerClient(docker).version();
  console.log(`Connected to Docker ${Version} at ${dockerHost()}.`);
} catch (error) {
  const { code, message } = error as NodeJS.ErrnoException;
  console.error(code === 'EADDRINUSE' ? `Port ${values.port} is already in use. Choose another one with "npm run proxy -- --port 23751".` : message);
  // Docker can still start later. Anything else is a reason to stop.
  if (!(error instanceof ConnectionError)) process.exit(1);
}
