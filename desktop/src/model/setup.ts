// What happens while a project is made, opened or made again: its files arrive, images are downloaded or built, and
// the containers start. wci tells it in events, and this turns them into what the project's page shows.

import type { BuildNews, EnvironmentContainer, EnvironmentEvent, EnvironmentStep, ProjectOperation } from '@cauldron/api-client';
import { StepLines, type LineList } from './logs.ts';
import { after, begin, type ImagePull, type Operation } from './operations.ts';

/** One thing after the other, for example `Cloning github.com/acme/shop`. */
export interface Stage extends EnvironmentStep {
  /** In milliseconds since 1970. */
  started: number;
  ended?: number;
}

export interface Setup extends Operation {
  stages: Stage[];
  /** What each container of the project is waiting for or doing. Empty if there is only the one to work in. */
  containers: EnvironmentContainer[];
}

export const beginSetup = ({ id, command, project, started }: Pick<ProjectOperation, 'id' | 'command' | 'project' | 'started'>): Setup => ({ ...begin(id, command, project, started), stages: [], containers: [] });

/** The setup after this event. The one before stays as it was. */
export function afterEvent(setup: Setup, event: EnvironmentEvent): Setup {
  switch (event.type) {
    case 'step':
      return { ...setup, stages: stagesAfter(setup.stages, event) };
    case 'containers':
      return { ...setup, containers: event.containers };
    case 'environment':
      return setup;
    default:
      return after(setup, event);
  }
}

function stagesAfter(stages: Stage[], { time, type, ...step }: EnvironmentStep & { time: number }): Stage[] {
  const last = stages.at(-1);
  const goesOn = last?.step === step.step && last.ended === undefined;
  const stage: Stage = { type, ...step, started: goesOn ? last.started : time, ...(step.status !== 'working' && { ended: time }) };
  return goesOn ? [...stages.slice(0, -1), stage] : [...stages, stage];
}

export const stageOf = ({ stages }: Setup, step: EnvironmentStep['step']): Stage | undefined => stages.findLast((stage) => stage.step === step);

/** The download that a container waits for. */
export const pullOf = ({ images }: Setup, { service, image }: Pick<EnvironmentContainer, 'service' | 'image'>): ImagePull | undefined =>
  images.findLast((pull) => pull.status === 'working' && (pull.name === image || (!!service && pull.service === service)));

/** What cannot be said about one container, such as the output of `git clone`. */
export const COMMON = '';

/** What programs write in the meantime, for each container of the project. */
export class SetupOutput {
  readonly #lists = new Map<string, StepLines>();
  /** The steps of builds that have a heading already, and where their output goes. */
  readonly #steps = new Map<string, string>();
  /** The name of the container to work in. What belongs to no service is about this one. */
  environment = COMMON;

  /** An empty list, if there is nothing yet. */
  of(name: string): LineList {
    return this.#list(name);
  }

  add(event: EnvironmentEvent): void {
    if (event.type === 'log') this.#list(event.name === 'git' ? COMMON : event.service || this.environment).line(event.text, event.time, event.stream === 'stderr');
    else if (event.type === 'build') this.#build(event.service || this.environment, event, event.time);
    else if (event.type === 'containers') this.environment = event.containers.find(({ isEnvironment }) => isEnvironment)?.name ?? COMMON;
  }

  #list(name: string): StepLines {
    let list = this.#lists.get(name);
    if (!list) this.#lists.set(name, (list = new StepLines()));
    return list;
  }

  #build(name: string, { vertexes = [], logs = [], error }: BuildNews, time: number): void {
    const list = this.#list(name);
    for (const { digest, name: title, started, completed, cached } of vertexes) {
      if (started && !this.#steps.has(digest)) {
        this.#steps.set(digest, name);
        // `[web 2/4] RUN npm ci`: everybody can see that this is about web.
        list.heading(title.replace(/^\[\S+ (\d+\/\d+)\]/, '[$1]') + (cached ? ' (as before)' : ''), Date.parse(started));
      }
      if (completed) list.end(digest, time);
    }
    for (const { vertex, stream, data } of logs) list.output(vertex, Uint8Array.fromBase64(data), time, stream === 2);
    if (error) for (const line of error.message.split('\n')) list.line(line, time, true);
  }
}
