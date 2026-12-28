// VS Code's Git waits at a socket for questions of its own helper programs, which need Node. Here, the programs in
// /opt/cauldron take their place, and their questions go other ways: see ../variables.ts. So nobody ever calls.

import { EventEmitter } from 'events';

class Server extends EventEmitter {
  listen(): void {}
  close(): void {}
}

export const createServer = () => new Server();
