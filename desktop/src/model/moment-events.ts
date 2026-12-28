// What a moment remembers of Docker's events.

import type { DockerClient, DockerEvent, MomentEvent } from '@cauldron/api-client';

/** What people remember too. */
const TOLD: Record<string, string[]> = {
  container: ['create', 'start', 'die', 'destroy', 'restart', 'pause', 'unpause', 'rename', 'oom', 'exec_start', 'exec_die', 'health_status'],
  image: ['pull', 'delete', 'untag'],
  volume: ['create', 'destroy'],
  network: ['create', 'destroy'],
};

/** Reads events in their order. Undefined for what nobody has to know later. */
export class MomentEvents {
  readonly #docker: DockerClient;
  /** The health check of each container, as its events call it. */
  readonly #checks = new Map<string, Promise<string | undefined>>();
  /** Health checks that run right now. */
  readonly #running = new Set<string>();

  constructor(docker: DockerClient) {
    this.#docker = docker;
  }

  async read(event: DockerEvent): Promise<MomentEvent | undefined> {
    const { Type, Action, Actor: { ID, Attributes }, timeNano } = event;
    if (!TOLD[Type]?.includes(Action.split(':')[0]!) || (await this.#isHealthCheck(event))) return undefined;
    return {
      time: timeNano / 1e6,
      type: Type as MomentEvent['type'],
      action: Action,
      id: ID,
      name: Attributes['name'] ?? ID,
      project: Attributes['com.docker.compose.project'] ?? null,
      exitCode: Attributes['exitCode'] === undefined ? null : Number(Attributes['exitCode']),
      exec: Attributes['execID'] ?? null,
    };
  }

  /** Docker tells about them as if somebody had run a program. Some containers have one every second. */
  async #isHealthCheck({ Action, Actor: { ID, Attributes } }: DockerEvent): Promise<boolean> {
    const exec = Attributes['execID'];
    if (exec === undefined) return false;
    if (Action === 'exec_die') return this.#running.delete(exec);
    let check = this.#checks.get(ID);
    if (!check) this.#checks.set(ID, (check = this.#checkOf(ID)));
    if (Action.trimEnd() !== `exec_start: ${await check}`) return false;
    this.#running.add(exec);
    return true;
  }

  async #checkOf(container: string): Promise<string | undefined> {
    try {
      const { Config } = await this.#docker.containers.inspect(container);
      const [kind, ...words] = Config.Healthcheck?.Test ?? [];
      if (kind === 'CMD') return words.join(' ');
      return kind === 'CMD-SHELL' ? ['/bin/sh', '-c', ...words].join(' ') : undefined;
    } catch {
      return undefined; // The container is gone.
    }
  }
}
