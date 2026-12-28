// What the lists of containers are about: the containers that there are, and those that a project is still going to have.

import type { ContainerSummary, Ending, Environment, EnvironmentContainer, MachinePull } from '@cauldron/api-client';
import { DEV_ENVIRONMENT, markOf, nameOf, type Mark } from '@cauldron/shared';
import type { RunsHere } from './runs.ts';
import { numberOf, projectOf, serviceName, serviceOf } from './projects.ts';
import { statusOf, type Status } from './status.ts';

export interface Item {
  /** Stays the same while the container for a plan is made, and made again. */
  id: string;
  /** Without the name of the project, because that is above it. */
  name: string;
  project: string | undefined;
  /** Another Compose project, which somebody has started in a terminal of this one. */
  group?: string;
  /** Not there yet, or not there any more. */
  container?: ContainerSummary;
  /** What its project says about it. */
  plan?: EnvironmentContainer;
  /** It is no container, but an image that a command in this container downloads. Nobody can cancel it here. */
  pulledBy?: string;
  /** Why it has ended, if it belongs to no project. */
  ending?: Ending;
  /** It could not start, because this one has failed or waits itself. */
  heldBy?: string;
}

export interface Project {
  name: string;
  /** Without one, Compose has made it and nobody works in it. */
  environment: Environment | undefined;
  items: Item[];
}

/** They only do something for Cauldron, such as cloning, for some seconds, and nobody works in them. */
export const isHelper = ({ Labels }: ContainerSummary): boolean => Labels?.['cauldron.environment.helper'] !== undefined;

/** Also before its container is there. */
export const markOfItem = ({ container, plan }: Item): Mark | undefined => (container && markOf(container)) ?? (plan?.isEnvironment ? DEV_ENVIRONMENT : undefined);

/** Projects by name, and then the containers without one, also those that are still on their way. */
export function arrange(containers: readonly ContainerSummary[], environments: readonly Environment[], { runs, endings }: Pick<RunsHere, 'runs' | 'endings'> = { runs: [], endings: [] }, pulls: readonly MachinePull[] = []): { projects: Project[]; others: Item[] } {
  const own = containers.filter((container) => !isHelper(container)).toSorted((a, b) => nameOf(a).localeCompare(nameOf(b), 'en', { numeric: true }));
  const members = Map.groupBy(own, (container) => projectNameOf(container, environments));
  const projects = environments.map((environment): Project => ({ name: environment.name, environment, items: planned(environment, own, members.get(environment.name) ?? []) }));
  const taken = new Set(projects.flatMap(({ items }) => items.flatMap(({ container }) => container?.Id ?? [])));
  // The name stays the same from the download to the container.
  const alone = (name: string): Pick<Item, 'id' | 'name' | 'project'> => ({ id: `/${name}`, name, project: undefined });
  const others: Item[] = runs.map(({ row }) => ({ ...alone(row.name), plan: row, container: own.find(({ Id }) => Id === row.container) }));
  others.push(...pulled(pulls, own));
  for (const [name, containers] of members) {
    const rest = containers.filter(({ Id }) => !taken.has(Id));
    if (name === undefined) {
      const isOnItsWay = (container: ContainerSummary) => runs.some(({ row }) => row.name === nameOf(container));
      const endingOf = ({ Id, State }: ContainerSummary) => (State === 'exited' ? endings.find(({ container }) => container === Id) : undefined);
      others.push(...rest.filter((container) => !isOnItsWay(container)).map((container) => ({ ...alone(nameOf(container)), container, ending: endingOf(container) })));
      continue;
    }
    const known = projects.find((project) => project.name === name);
    const project = known ?? { name, environment: undefined, items: [] };
    if (!known) projects.push(project);
    // While Compose replaces a container, there are two with the same number.
    const isReplaced = (container: ContainerSummary) => project.items.some(({ container: other }) => other && serviceOf(container) && projectOf(other) === projectOf(container) && serviceOf(other) === serviceOf(container) && numberOf(other) === numberOf(container));
    const added = rest.filter((container) => !isReplaced(container)).map((container): Item => {
      const compose = projectOf(container);
      const isOther = !!compose && compose !== name && compose !== known?.environment?.project;
      return { id: container.Id, name: serviceName(container), project: name, ...(isOther && { group: compose }), container };
    });
    // The groups come after what belongs to the project itself.
    project.items.push(...added.sort((a, b) => (a.group ?? '').localeCompare(b.group ?? '', 'en', { numeric: true })));
  }
  return { projects: projects.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true })), others };
}

/** What `docker run` in a terminal downloads is not a container yet. What the page and projects download is in their own rows. */
function pulled(pulls: readonly MachinePull[], containers: readonly ContainerSummary[]): Item[] {
  // Two terminals can want the same image.
  const byImage = Map.groupBy(pulls.filter(({ by }) => by !== null), ({ image }) => image);
  return [...byImage].map(([image, [pull]]) => {
    const { by, done, total } = pull!;
    const container = containers.find(({ Id }) => Id === by);
    const plan: EnvironmentContainer = {
      name: image, service: null, isEnvironment: false, image, dockerfile: null, unusedDockerfile: null, container: null,
      state: 'working', text: `downloading ${image}`, since: 0, ...(total > 0 && { current: done, total }),
    };
    return { id: `pull ${image}`, name: image, project: undefined, plan, pulledBy: container ? nameOf(container) : '' };
  });
}

/** Its own containers, and then each group as a project by itself, which can start and stop alone. */
export function groupsOf(items: readonly Item[]): { own: Item[]; groups: Project[] } {
  const groups = Map.groupBy(items, ({ group }) => group);
  const own = groups.get(undefined) ?? [];
  groups.delete(undefined);
  return { own, groups: [...groups].map(([name, items]) => ({ name: name!, environment: undefined, items })) };
}

const isToWorkIn = ({ Labels }: ContainerSummary): boolean => Labels?.['cauldron.environment'] !== undefined;

function projectNameOf(container: ContainerSummary, environments: readonly Environment[]): string | undefined {
  const label = container.Labels?.['cauldron.environment'];
  if (label) return label;
  // Somebody has started it in a terminal of the project, perhaps with a Compose file of its own. It stops and goes with the project.
  const owner = container.Labels?.['cauldron.project'];
  if (owner && environments.some(({ name }) => name === owner)) return owner;
  const project = projectOf(container);
  // The Compose project of an environment can have another name than the environment.
  return project && (environments.find((environment) => environment.project === project)?.name ?? project);
}

/** In the order in which wci has them: first the one to work in, and then as in the Compose file. */
function planned(environment: Environment, containers: readonly ContainerSummary[], members: readonly ContainerSummary[]): Item[] {
  const plans = environment.containers.length > 0 || environment.runsOnly ? environment.containers : [planOf(environment)];
  const held = heldBack(plans);
  return plans.map((plan) => ({
    id: `${environment.name}/${plan.name}`,
    name: plan.name,
    project: environment.name,
    plan,
    ...(held.has(plan.name) && { heldBy: held.get(plan.name) }),
    // Docker knows a new container a moment before wci says which one it is.
    container: containers.find(({ Id }) => Id === plan.container) ?? members.find((container) => (plan.service ? serviceOf(container) === plan.service && projectOf(container) === (environment.project ?? environment.name) : plan.isEnvironment && isToWorkIn(container))),
  }));
}

/** Whoever repairs what has failed does not have to start these. `web` waits for `api`, also if that waits for `db`. */
function heldBack(plans: readonly EnvironmentContainer[]): Map<string, string> {
  const held = new Map<string, string>();
  const stands = (name: string) => held.has(name) || plans.some((plan) => plan.name === name && plan.state === 'failed');
  // One more round for each container that waits for another one that waits.
  for (const _ of plans) {
    for (const { name, state, container, waitsFor } of plans) {
      const other = state === 'stopped' && !container ? waitsFor?.find(stands) : undefined;
      if (other) held.set(name, other);
    }
  }
  return held;
}

/** If there is only the one to work in, wci says about it what it says about the environment. */
function planOf({ name, container, state, image, operation, created, volume }: Environment): EnvironmentContainer {
  const isBusy = !!operation && operation.ended === null;
  const hasFiles = volume !== null || container !== null;
  const failed = hasFiles && hasEndedBadly(operation) && state !== 'running';
  return {
    name,
    service: null,
    isEnvironment: true,
    image,
    dockerfile: null,
    unusedDockerfile: null,
    container,
    state: state === 'running' ? 'running' : !hasFiles ? 'waiting' : isBusy ? 'working' : failed ? 'failed' : 'stopped',
    text: state === 'running' ? 'runs' : !hasFiles ? 'waits for files' : isBusy ? 'starts' : failed ? 'failed to start' : 'stopped',
    since: operation?.started ?? created,
    ...(failed && operation?.error && { problem: { text: operation.error, range: null, output: [], missing: null } }),
  };
}

/** Ctrl+C is not a failure. */
const INTERRUPTED = 130;

export const hasEndedBadly = (operation: Environment['operation']): boolean => !!operation && operation.ended !== null && operation.code !== 0 && operation.code !== INTERRUPTED;

/** What wci does with the whole project right now, if it takes something away. */
export function endingOf({ environment }: Pick<Project, 'environment'>): 'stopping' | 'removing' | undefined {
  const { command, ended } = environment?.operation ?? { ended: 0 };
  if (ended !== null) return undefined;
  return command === 'stop' ? 'stopping' : command === 'rm' ? 'removing' : undefined;
}

/** Off, and that is right: it only starts when somebody needs it. */
export const isSpare = ({ plan, container }: Item): boolean => plan?.starts !== undefined && plan.state === 'stopped' && container?.State !== 'running';

/** Whether something happens to it that somebody could wait for. */
export const isInTheMaking = ({ plan }: Item): boolean => plan?.state === 'working' || plan?.state === 'waiting';

/** While something is still being made, nothing that is there already moves, because somebody could be about to click on it. */
export const isUnderWay = ({ environment, items }: Pick<Project, 'environment' | 'items'>): boolean =>
  (!!environment?.operation && environment.operation.ended === null && !endingOf({ environment })) || items.some(isInTheMaking);

/** The state of its mark. */
export function statusOfItem(item: Item): Status {
  // Its exit code does not matter. When the page was closed, its program did not end well either.
  if (isSpare(item)) return 'exited';
  const { container, plan, heldBy, ending } = item;
  if (plan?.state === 'failed') return 'failed';
  if (ending?.names.length) return 'asks';
  if (plan?.problem?.missing || (plan?.lacks?.length && container?.State !== 'running')) return 'asks';
  if (plan?.state === 'working') return 'starting';
  if (plan?.state === 'waiting' || heldBy) return 'waiting';
  return container ? statusOf(container) : 'exited';
}

/** What a container is for, in a few words. */
export function purposeOf({ container, plan, pulledBy }: Item): { text: string; note?: string } {
  if (pulledBy !== undefined) return { text: pulledBy && `pulled by ${pulledBy}` };
  if (!plan) return { text: container?.Image ?? '' };
  if (plan.isEnvironment) return { text: plan.languages?.length ? listed(plan.languages) : (plan.image ?? container?.Image ?? '') };
  if (plan.dockerfile) return { text: `built from ${plan.dockerfile}` };
  return { text: plan.image ?? '', ...(plan.unusedDockerfile && { note: `${plan.unusedDockerfile} is not used` }) };
}

/** `web, api and db` */
export const listed = (names: readonly string[]): string => (names.length < 2 ? names.join() : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Those that need somebody first, then those that something happens to, and at the end what is off. */
const MOST_URGENT: Status[] = ['failed', 'asks', 'unhealthy', 'again', 'stopping', 'restarting', 'removing', 'starting', 'waiting', 'checked', 'paused', 'running', 'healthy', 'created', 'exited'];

/** The state of a project is the most urgent one of its containers. */
export const statusOfProject = ({ items }: Project): Status => MOST_URGENT.find((status) => items.some((item) => statusOfItem(item) === status)) ?? 'exited';
