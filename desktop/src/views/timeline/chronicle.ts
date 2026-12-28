// Tells what has happened, in the words that people remember it by: `notes started`, `npm run migrate
// exited with 1`, `cache removed`. Docker sends up to six events for one of these.

import type { MomentEvent } from '@cauldron/api-client';

export type HappeningKind = 'start' | 'end' | 'failure' | 'removal' | 'run' | 'pull' | 'other';

export interface Happening {
  /** When it began. The moment to go back to is the last one before this. */
  time: number;
  /** When it was over. */
  end: number;
  kind: HappeningKind;
  /** `worker-2 ran out of memory` */
  words: string;
  /** The same within a sentence, after `before` or `after`: `worker-2 ran out of memory`, `pulling postgres`. */
  phrase: string;
  /** What else helps to recognize it: the project, or the containers of a project. */
  detail: string;
}

/** What one container did, or one image or volume. */
interface Act {
  time: number;
  end: number;
  kind: HappeningKind;
  /** What the subject did, for example `started`. Those of one project with the same one belong together. */
  verb: string;
  subject: string;
  project: string | null;
  id: string;
  /** For what is not told together with others. */
  told?: Told;
  times?: number;
}

type Told = Pick<Happening, 'words' | 'phrase' | 'detail'>;

const SECOND = 1000;
/** `docker compose up` takes a while until everything has started. */
const TOGETHER = 60 * SECOND;
/** A container that does its work and is gone again is one thing. */
const SHORT = 10 * SECOND;
/** Between the events of a single command. */
const AT_ONCE = 3 * SECOND;
/** How long `docker restart` waits for the program, and a little more. */
const RESTART = 15 * SECOND;
/** A restart policy waits longer each time, up to a minute. */
const AGAIN = 2 * 60 * SECOND;

/** SIGKILL and SIGTERM, which come from `docker stop` and `docker rm --force`. */
const KILLED = new Set([137, 143]);
/** Somebody has stopped it, also with Ctrl-C. */
const STOPPED = new Set([130, ...KILLED]);

/** What somebody does to a container. In a sentence, `web removed` is `web was removed`. */
const DONE_TO_IT = new Set(['created', 'paused', 'removed', 'restarted', 'stopped']);

/** The events can be in any order, and some can be there twice. The oldest happening comes first. */
export function chronicle(events: readonly MomentEvent[]): Happening[] {
  const once = new Map(events.map((event) => [`${event.time} ${event.id} ${event.action}`, event]));
  const byId = Map.groupBy([...once.values()].sort((a, b) => a.time - b.time), ({ type, id }) => `${type} ${id}`);
  const acts = [...byId.values()].flatMap((own) => (own[0]!.type === 'container' ? ofContainer(own) : ofOthers(own)));
  return together(repeated(acts.sort((a, b) => a.time - b.time)));
}

function ofContainer(events: MomentEvent[]): Act[] {
  const { id, project } = events[0]!;
  const acts: Act[] = [];
  const add = (event: MomentEvent, kind: HappeningKind, verb: string, { end = event.time, told }: { end?: number; told?: Told } = {}) => acts.push({ time: event.time, end, kind, verb, subject: shortName(event), project, id, told });
  const life = events.filter(({ action }) => /^(create|start|die|destroy|restart|oom)$/.test(action));
  const next = ({ time }: MomentEvent, action: string, within: number) => life.find((event) => event.action === action && event.time >= time && event.time - time <= within);
  const last = ({ time }: MomentEvent, action: string, within: number) => life.findLast((event) => event.action === action && event.time <= time && time - event.time <= within);
  /** It has done its work, and that was all it was there for. */
  const hasRun = (start: MomentEvent | undefined, end: MomentEvent | undefined) => start !== undefined && end !== undefined && !KILLED.has(end.exitCode ?? 0) && next(end, 'destroy', AT_ONCE) !== undefined;
  /** Somebody ran a program: `docker exec`, or a container that is only there for that. */
  const ran = (event: MomentEvent, name: string, place: string, end?: MomentEvent) => {
    const words = end && isFailure(end) ? `${name} exited with ${end.exitCode}` : `Ran ${name}`;
    add(event, end && isFailure(end) ? 'failure' : 'run', '', { end: end?.time, told: { words, phrase: name, detail: place } });
  };

  for (const event of events) {
    const { action, exitCode, exec } = event;
    if (action === 'create' && !life.some((other) => other.action === 'start' && other.time >= event.time)) add(event, 'other', 'created');
    if (action === 'start') {
      if (next(event, 'restart', AT_ONCE)) continue;
      const end = next(event, 'die', SHORT);
      if (hasRun(event, end)) ran(event, event.name, project ?? '', end);
      else add(event, 'start', 'started');
    }
    if (action === 'restart') add({ ...event, time: last(event, 'die', RESTART)?.time ?? event.time }, 'start', 'restarted', { end: event.time });
    if (action === 'die') {
      const isRemoval = !isFailure(event) && next(event, 'destroy', AT_ONCE);
      const isRestart = life.some((other) => other.action === 'restart' && other.time >= event.time && other.time - event.time <= RESTART);
      if (hasRun(last(event, 'start', SHORT), event) || isRemoval || isRestart) continue;
      if (last(event, 'oom', AT_ONCE)) add(event, 'failure', 'ran out of memory');
      else if (isFailure(event)) add(event, 'failure', `exited with ${exitCode}`);
      else add(event, 'end', exitCode && STOPPED.has(exitCode) ? 'stopped' : 'exited');
    }
    if (action === 'destroy') {
      const end = last(event, 'die', AT_ONCE);
      if (hasRun(end && last(end, 'start', SHORT), end)) continue;
      add({ ...event, time: end && !isFailure(end) ? end.time : event.time }, 'removal', 'removed', { end: event.time });
    }
    if (action === 'pause') add(event, 'other', 'paused');
    if (action === 'unpause') add(event, 'other', 'went on');
    if (action === 'health_status: unhealthy') add(event, 'failure', 'became unhealthy');
    const place = project ? `${shortName(event)} in ${project}` : event.name;
    if (action.startsWith('exec_start: ')) ran(event, action.slice('exec_start: '.length), place, events.find((other) => other.action === 'exec_die' && other.exec !== null && other.exec === exec));
    // It began before the machine went back, and ended on another branch.
    if (action === 'exec_die' && isFailure(event) && !events.some((other) => other.exec === exec && other.action !== 'exec_die')) ran(event, 'A program', place, event);
  }
  return acts;
}

function ofOthers(events: MomentEvent[]): Act[] {
  return events.flatMap(({ type, action, id, name, project, time }): Act[] => {
    const act = { time, end: time, id, project, subject: name, verb: '' };
    const removed = (what: string): Act => ({ ...act, kind: 'removal', told: { words: `${what} ${name} removed`, phrase: `${what.toLowerCase()} ${name} was removed`, detail: '' } });
    if (type === 'image' && action === 'pull') return [{ ...act, kind: 'pull', verb: 'pulled', project: null, subject: imageName(name) }];
    if (type === 'image' && action === 'delete') return [removed('Image')];
    // Volumes and networks come with a project, so only what is lost is worth a word.
    if (type === 'volume' && action === 'destroy') return [removed('Volume')];
    return [];
  });
}

/** A program that fails, starts and fails again does the same thing many times. */
function repeated(acts: Act[]): Act[] {
  const result: Act[] = [];
  const loops = new Map<string, { failure: Act; verb: string; times: number }>();
  for (const act of acts) {
    if (act.kind !== 'failure' || act.told) {
      result.push(act);
      continue;
    }
    const loop = loops.get(act.id);
    if (loop && loop.verb === act.verb && act.time - loop.failure.end <= AGAIN) {
      loop.times++;
      loop.failure.end = act.end;
      loop.failure.times = loop.times;
      // The starts in between say nothing new.
      for (let i = result.length - 1; result[i] !== loop.failure; i--) if (result[i]!.id === act.id && result[i]!.kind === 'start') result.splice(i, 1);
      continue;
    }
    loops.set(act.id, { failure: act, verb: act.verb, times: 1 });
    result.push(act);
  }
  return result;
}

/** `db started` and `app started` in the same project are `notes started`. */
function together(acts: Act[]): Happening[] {
  const groups: Act[][] = [];
  for (const act of acts) {
    const mayJoin = !act.told && act.kind !== 'failure' && (act.project !== null || act.kind === 'pull');
    const group = mayJoin ? groups.findLast(([first]) => first!.verb === act.verb && first!.project === act.project && !first!.told) : undefined;
    if (group && act.time - Math.max(...group.map(({ end }) => end)) <= TOGETHER) group.push(act);
    else groups.push([act]);
  }
  return groups.map((group) => {
    const { time, kind, verb, project, told, times } = group[0]!;
    const when = { time, end: Math.max(...group.map(({ end }) => end)), kind };
    if (told) return { ...when, ...told };
    const subjects = [...new Set(group.map(({ subject }) => subject))];
    if (kind === 'pull') return { ...when, words: `Pulled ${listOf(subjects)}`, phrase: `pulling ${listOf(subjects)}`, detail: '' };
    const subject = project && subjects.length > 1 ? project : subjects[0]!;
    return { ...when, words: `${subject} ${verb}${times ? ` (${times} times)` : ''}`, phrase: `${subject} ${DONE_TO_IT.has(verb) ? 'was ' : ''}${verb}`, detail: subject === project ? listOf(subjects) : (project ?? '') };
  });
}

const isFailure = ({ exitCode }: MomentEvent): boolean => !!exitCode && !STOPPED.has(exitCode);

/** `notes-db-1` is `db` where the project is shown too. */
function shortName({ name, project }: MomentEvent): string {
  if (!project || !name.startsWith(`${project}-`)) return name;
  return name.slice(project.length + 1).replace(/-1$/, '');
}

/** Without the tag, which is nearly always the same, and without Docker Hub. */
const imageName = (name: string): string => name.replace(/^docker\.io\/(library\/)?/, '').replace(/(@sha256)?:[^/]*$/, '');

const MOST = 4;

function listOf(names: string[]): string {
  const shown = names.length > MOST ? [...names.slice(0, MOST - 1), `${names.length - MOST + 1} more`] : names;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : (shown[0] ?? '');
}
