import type { Connection } from '@cauldron/api-client';
import { connectToProxy } from '@cauldron/shared';
import type { Pc } from '../simulation/pc.ts';
import type { Repositories } from '../simulation/programs/git.ts';
import { startStandIn } from '../simulation/start.ts';
import { showPreviews } from './previews.ts';
import { withProjects } from './projects.ts';
import { tellStory } from './story.ts';

/** Nobody who works on a view wants to wait for pulls. */
const images = ['alpine', 'nginx:alpine', 'nginx:alpine-slim', 'node:24-alpine', 'postgres:17-alpine', 'python:3.13-alpine', 'redis:alpine', 'redis:7-alpine'];

/** Previews have names such as 8080.localhost. An address in numbers has nothing in front of it. */
export const hasPreviews = /(^|\.)localhost$/.test(location.hostname);

export interface StartedEngine {
  connection: Connection;
  /** As in `StandIn`. */
  person?: Connection;
  /** Resolves after the requested services have started. */
  ready: Promise<unknown>;
  /** Where somebody can start cauldron-bridge. A real Docker has none. */
  pc?: Pc;
}

/**
 * Connects to an engine: normally to wci in this page, with a stand-in for the machine, and with
 * `?docker=http://127.0.0.1:23750/#...` to a real Docker, through the development proxy.
 * In development, `?run=stack,http` starts both service groups. `?story` adds a long timeline. With `?pace=0.1`,
 * projects need a tenth of the time. With `?unkept`, the browser has not promised to keep anything,
 * and with `?room=20`, it has room for 20 programs. With `?room=lost`, the browser gives it no more.
 */
export async function startEngine(options: URLSearchParams): Promise<StartedEngine> {
  const docker = options.get('docker');
  if (docker) return { connection: connectToProxy(docker), ready: Promise.resolve() };
  const run = options.get('run') ?? 'stack';
  const realProjects = options.has('real-projects');
  // Stand-in Git reads only in-memory repositories supplied by the test.
  const repositories = import.meta.env.DEV && realProjects ? (window as Window & { repositories?: Repositories }).repositories : undefined;
  const standIn = await startStandIn({ images: run ? images : [], repositories });
  const { machine } = standIn;
  if (options.has('unkept')) machine.runtime.promiseNothing();
  if (options.get('room') === 'lost') machine.runtime.hasLostRoom = true;
  else if (options.has('room')) machine.runtime.most = Number(options.get('room'));
  const connection = realProjects ? standIn.connection : withProjects(standIn.connection, Number(options.get('pace') ?? 1));
  if (hasPreviews) showPreviews(machine.kernel.outside);
  const start = async () => {
    if (import.meta.env.DEV && run && run !== 'none') {
      const { startServices } = await import('./services.ts');
      await startServices(connection, run);
    }
    if (options.has('story')) await tellStory(standIn);
  };
  return { connection, person: standIn.person, ready: start(), pc: machine.kernel.outside.pc };
}
