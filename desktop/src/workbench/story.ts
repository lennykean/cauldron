// Simulated history for exercising long timelines and branches with `?story`.

import { DockerClient, type ContainerSummary, type Moment, type MomentEvent } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import type { Saved } from '../simulation/moments.ts';
import type { StandIn } from '../simulation/start.ts';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

function historyOf(live: ContainerSummary[], now: number): MomentEvent[] {
  const events: MomentEvent[] = [];
  const record = (container: ContainerSummary, minutesAgo: number, action: string, exitCode: number | null = null) => {
    const project = container.Labels?.['com.docker.compose.project'] ?? null;
    events.push({ time: now - minutesAgo * MINUTE, type: 'container', action, id: container.Id, name: nameOf(container), project, exitCode, exec: null });
  };
  for (const container of live) record(container, 156, 'start');
  const service = live.find(({ Labels }) => Labels?.['com.docker.compose.service'] === 'client') ?? live[0];
  if (service) {
    // The first failures and the removal are on branches that end in a restore.
    record(service, 58, 'die', 1);
    record(service, 57, 'start');
    record(service, 56, 'die', 1);
    record(service, 9, 'die', 3);
    record(service, 8.8, 'start');
    record(service, 4, 'die', 0);
    record(service, 3.99, 'destroy');
  }
  return events;
}

const NAMES: [number, string][] = [
  [1.83 * HOUR, 'Initial state'],
  [41 * MINUTE, 'Checkpoint'],
];
const JUMPS = [
  { ago: 55 * MINUTE, to: 60 * MINUTE },
  { ago: 2.33 * MINUTE, to: 4.5 * MINUTE },
];
/** CPUs: how long ago it began, how long it took, and how many. */
const BURSTS = [
  [2.6 * HOUR, 6 * MINUTE, 1.6],
  [1.2 * HOUR, 40 * SECOND, 0.4],
  [58 * MINUTE, 90 * SECOND, 1.1],
  [56.8 * MINUTE, 30 * SECOND, 0.7],
  [53 * MINUTE, 80 * SECOND, 1.2],
  [21.6 * MINUTE, 12 * MINUTE, 3.1],
  [9 * MINUTE, 4.5 * MINUTE, 2.1],
] as const;

function cpuAt(ago: number): number {
  const noise = 0.5 + 0.5 * Math.sin(ago / 7000) * Math.sin(ago / 2300 + 1);
  return BURSTS.reduce((sum, [begin, length, cpus]) => sum + (ago < begin && ago > begin - length ? cpus * (0.65 + 0.35 * noise) : 0), 0.012 + 0.02 * noise);
}

/** The machine thins out what is older. */
const every = (age: number) => (age < MINUTE ? SECOND : age < 10 * MINUTE ? 10 * SECOND : age < HOUR ? MINUTE : 10 * MINUTE);

export async function tellStory({ connection, moments }: StandIn): Promise<void> {
  const docker = new DockerClient(connection);
  const now = Date.now();
  const live = await docker.containers.list({ all: true });
  const known = new Map(live.map((container) => [nameOf(container), container]));
  const history = historyOf(live, now);
  const [volumes, networks, images] = await Promise.all([docker.volumes.list(), docker.networks.list(), docker.images.list()]);

  const times: { ago: number; cause: Moment['cause']; name: string | null }[] = [];
  for (let ago = 2.63 * HOUR; ago > SECOND; ago -= every(ago)) times.push({ ago, cause: 'time', name: null });
  for (const [ago, name] of NAMES) times.push({ ago, cause: 'request', name });
  for (const { ago, to } of JUMPS) times.push({ ago, cause: 'restore', name: null }, { ago: to, cause: 'time', name: null });
  times.sort((a, b) => b.ago - a.ago);

  const past: Saved[] = [];
  let [current, last]: [Saved | undefined, number] = [undefined, 2.63 * HOUR];
  for (const { ago, cause, name } of times) {
    const jump = JUMPS.find((jump) => last >= jump.ago && ago < jump.ago);
    if (jump) current = past.findLast(({ moment }) => moment.time <= now - jump.to);
    const events = history.filter(({ time }) => time >= now - last && time < now - ago);
    const steps = Math.max(1, Math.round((last - ago) / SECOND));
    const cpu = Array.from({ length: steps }, (_, i) => cpuAt(ago + ((last - ago) * (i + 0.5)) / steps)).reduce((sum, cpus) => sum + (cpus * (last - ago)) / steps, 0);
    const moment: Moment = { id: `story-${past.length}`, parent: current?.moment.id ?? null, time: now - ago, cause, name, size: 400_000 + events.length * 900_000, pause: 21, cpu, events };
    const containers = afterwards(current?.kept.containers.map(({ summary }) => summary) ?? [], events, known, moment.time);
    current = { moment, kept: { containers: containers.map((summary) => ({ summary, details: undefined, files: undefined, programs: new Map() })), volumes: volumes.map(({ Name, Labels }) => ({ name: Name, labels: Labels, files: undefined })), networks, images: images.flatMap(({ RepoTags }) => RepoTags ?? []) } };
    past.push(current);
    last = ago;
  }
  moments.adopt(past, current!.moment.id);
}

function afterwards(before: ContainerSummary[], events: MomentEvent[], known: ReadonlyMap<string, ContainerSummary>, time: number): ContainerSummary[] {
  const now = new Map(before.map((container) => [nameOf(container), container]));
  for (const { action, name, exitCode } of events) {
    const container = known.get(name);
    if (!container) continue;
    if (action === 'start') now.set(name, { ...container, State: 'running', Status: 'Up 1 minute', Created: time / 1000 });
    if (action === 'die') now.set(name, { ...container, State: 'exited', Status: `Exited (${exitCode ?? 0}) 1 minute ago` });
    if (action === 'destroy') now.delete(name);
  }
  return [...now.values()];
}
