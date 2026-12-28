// Which function plays which program.

import type { Programs } from '../kernel.ts';
import type { Main } from '../process.ts';
import { git } from './git.ts';
import { node, python } from './interpreters.ts';
import { nginx, nginxEntrypoint } from './nginx.ts';
import { pgIsReady, postgres, postgresEntrypoint, psql } from './postgres.ts';
import { redisCli, redisServer } from './redis.ts';
import { caddy, hello, httpd, mariadb, mariadbEntrypoint, memcached, whoami } from './servers.ts';
import { findInPath, sh } from './shell.ts';
import { TOOLS } from './tools.ts';

const PROGRAMS: Record<string, Main> = {
  ash: sh, bash: sh, caddy, dash: sh, git, hello, httpd, 'httpd-foreground': httpd, mariadbd: mariadb, memcached, nginx, node,
  pg_isready: pgIsReady, postgres, psql, python, python3: python, 'redis-cli': redisCli, 'redis-server': redisServer, sh, whoami,
};

/** docker-entrypoint.sh of the images for node and memcached: puts the name of the program in front if it is missing. */
const simpleEntrypoint = (name: string): Main => async (process) => {
  const args = process.args.slice(1);
  const isMissing = args[0]?.startsWith('-') || (name === 'node' && !findInPath(process, args[0] ?? ''));
  return process.exec(isMissing ? [name, ...args] : args);
};

/** docker-entrypoint.sh of the image for Redis, which gives up root. */
const redisEntrypoint: Main = async (process) => {
  let args = process.args.slice(1);
  if (args[0]?.startsWith('-') || args[0]?.endsWith('.conf')) args = ['redis-server', ...args];
  if (args[0] === 'redis-server' && process.user.uid === 0) {
    process.user = process.container.findUser('redis');
    await process.print('Starting Redis Server\n');
  }
  return process.exec(args);
};

/** The entrypoints are long shell scripts. What they do is the same for all versions, so they are functions here. */
const ENTRYPOINTS: [mark: RegExp, main: Main][] = [
  [/docker-entrypoint\.d/, nginxEntrypoint],
  [/redis-server/, redisEntrypoint],
  [/initdb/, postgresEntrypoint],
  [/set -- memcached/, simpleEntrypoint('memcached')],
  [/set -- node/, simpleEntrypoint('node')],
];

export const programs: Programs = (path, _args, container, file) => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name === 'docker-entrypoint.sh') {
    // The one for MariaDB is so long that the catalog only has its size.
    if (!file.data) return container.files.look('/usr/sbin/mariadbd') ? mariadbEntrypoint : null;
    const text = new TextDecoder().decode(file.data);
    return ENTRYPOINTS.find(([mark]) => mark.test(text))?.[1] ?? null;
  }
  // A script of the user can have the name of a tool.
  const isScript = file.data?.[0] === 35 && file.data[1] === 33;
  const program = PROGRAMS[/^python3\.\d+$/.test(name) ? 'python' : name];
  if (program && (!isScript || program === httpd)) return program;
  return isScript ? null : (Object.hasOwn(TOOLS, name) ? TOOLS[name]! : null);
};
