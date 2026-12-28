import type { ContainerSummary, MachineProcess, OpenPort } from '@cauldron/api-client';
import type { PublishedPort } from '../../model/ports.ts';
import type { Action, Questions } from '../../protocol.ts';

/** Docker and the network can report a changed binding at different times. */
export function fixedPort(ports: readonly OpenPort[] | undefined, source: PublishedPort | undefined, target: string | undefined) {
  if (source?.protocol !== 'tcp' || source.container.Id !== target) return;
  return ports?.find((open) => open.openedBy === 'settings' && open.container === target && open.hostPort === source.port && open.port === source.inside);
}

/** NetworkMode names the immediate owner by ID. A sidecar can itself have a sidecar. */
function sharesNetwork(containers: readonly ContainerSummary[], id: string, target: string): boolean | undefined {
  for (let depth = 0; depth <= containers.length; depth++) {
    if (id === target) return true;
    const mode = containers.find((container) => container.Id === id)?.HostConfig?.NetworkMode;
    if (!mode) return;
    if (!mode.startsWith('container:')) return false;
    id = mode.slice('container:'.length);
  }
}

type Listeners = { container: string; listening?: MachineProcess['listening'] };

/** A published port stays mapped after the last listener closes. An empty machine snapshot tells us nothing. */
export function isListening(processes: readonly Listeners[] | undefined, id: string, inside: number, containers: readonly ContainerSummary[]): boolean | undefined {
  if (!processes?.some(({ container }) => container === id)) return;
  let unknown = false;
  for (const { container, listening } of processes) {
    if (listening && !listening.some(({ protocol, port }) => protocol === 'tcp' && port === inside)) continue;
    const shared = sharesNetwork(containers, container, id);
    if (shared && listening) return true;
    if (shared !== false) unknown = true;
  }
  return unknown ? undefined : false;
}

/** A port shown in this window may have belonged to another project or to a service alongside the editor. */
export function recoveryTarget(containers: readonly ContainerSummary[], place: string | undefined, project: string | undefined, previous: string | undefined): string | undefined {
  if (!place || (project && project !== place)) return;
  const matches = containers.filter(({ State, Doing, Labels }) => State === 'running' && !Doing && Labels?.['cauldron.environment'] === place);
  const target = matches.length === 1 ? matches[0]!.Id : undefined;
  return previous && previous !== target ? undefined : target;
}

export function recoveryActions(container: string, tasks: Questions['previewTasks']['answer'] | undefined) {
  const buttons: { label: string; action: Action }[] = [];
  if (!tasks) return buttons;
  if (tasks.startup) buttons.push({ label: 'Run Startup Task', action: { action: 'task', container, startup: tasks.startup } });
  buttons.push({ label: 'Run Task…', action: { action: 'task', container } });
  buttons.push({ label: 'Open Terminal', action: { action: 'terminal', container } });
  return buttons;
}

/** An unrelated container can have a saved binding for the same port. */
export function stoppedCandidates(containers: readonly ContainerSummary[], previous?: string) {
  return containers.filter(({ State, Id }) => State !== 'running' && (!previous || Id === previous));
}
