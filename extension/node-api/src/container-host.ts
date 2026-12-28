// A container as the computer behind Node's modules, for extensions of the editor.

import { CauldronClient, DockerClient, type Connection } from '@cauldron/api-client';
import type { Environment } from '../../container-tools/api.ts';
import { engineFiles } from './engine-files.ts';
import { systemError, type Host } from './host.ts';

export function containerHost(connection: Connection, environment: Environment): Host {
  const { container, home, user, env } = environment;
  const cauldron = new CauldronClient(connection);
  const docker = new DockerClient(connection);
  /** The processes of this container. */
  const processes = async () => (await cauldron.machine()).processes.filter((process) => process.container === container);
  return {
    home,
    user,
    env,
    files: engineFiles(cauldron, { container }),
    // The environment adds its variables to those that it gets. Here, `env` is everything.
    spawn: (command, args, { cwd, env: wanted }) => environment.spawn(command, args, { cwd, env: { ...without(env, wanted), ...wanted } }),
    async connect(port, name) {
      const other = name === undefined ? container : await findContainer(docker, name, container);
      if (other === container) return environment.connect(port);
      if (!other) throw systemError('ENOTFOUND', 'getaddrinfo');
      return cauldron.connect(other, port);
    },
    listen: (place) => cauldron.listen(container, 'path' in place ? { ...place, user } : place),
    async isAlive(pid) {
      return (await processes()).some((process) => process.pid === pid);
    },
    async killTree(root, signal) {
      const all = await processes();
      const tree = [root];
      for (const pid of tree) tree.push(...all.filter(({ parent }) => parent === pid).map(({ pid }) => pid));
      const { ended, stdout, stderr } = environment.spawn('kill', ['-s', signal.replace(/^SIG/, ''), ...tree.map(String)]);
      await Promise.all([ended, stdout.cancel(), stderr.cancel()]);
    },
  };
}

/**
 * The running container that has this name for the containers next to it: its own one, that of its service in a Compose
 * project, or its address. It does not have to be on the same network. If there are several, one of the project of
 * `from` comes first.
 */
export async function findContainer(docker: DockerClient, name: string, from: string): Promise<string | undefined> {
  const all = await docker.containers.list();
  const project = (id: string | undefined) => all.find(({ Id }) => Id === id)?.Labels['cauldron.project'];
  const found = all.filter(({ Id, Names, Labels, NetworkSettings: { Networks } }) => {
    const names = [...(Names ?? []).map((name) => name.slice(1)), Labels['com.docker.compose.service'], ...Object.values(Networks).flatMap(({ IPAddress, Aliases }) => [IPAddress, ...(Aliases ?? [])])];
    return names.includes(name) || (name.length >= 12 && Id.startsWith(name));
  });
  return (found.find(({ Id }) => project(Id) !== undefined && project(Id) === project(from)) ?? found[0])?.Id;
}

/** Undefined for each variable of the first that the second does not have. */
const without = (all: Readonly<Record<string, string>>, wanted: Record<string, string>) =>
  Object.fromEntries(Object.keys(all).filter((name) => !(name in wanted)).map((name) => [name, undefined]));
