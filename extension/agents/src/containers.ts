// The `Containers` implementation handles approval for MCP requests to run commands or change containers.

import type { Tool } from './mcp.ts';

export interface ContainerInfo {
  name: string;
  image: string;
  /** For people: `Up 3 minutes`. */
  status: string;
  /** Such as `8080->80/tcp`. */
  ports: string[];
  /** The one that the agent runs in. */
  isHere: boolean;
}

export interface NewContainer {
  image: string;
  /** The name for others in the project: `redis`. */
  name: string;
  command?: string;
  env: Record<string, string>;
}

export interface Containers {
  list(): Promise<ContainerInfo[]>;
  /** The last lines that it has written. */
  logs(name: string, lines: number, signal: AbortSignal): Promise<string>;
  /** What the command writes goes to `onOutput`. Resolves with its exit code. */
  run(name: string, command: string, onOutput: (text: string) => void, signal: AbortSignal): Promise<number>;
  change(name: string, act: ChangeAct, signal: AbortSignal): Promise<void>;
  /** Resolves with its whole name and where others reach it, once it runs. */
  create(container: NewContainer, signal: AbortSignal): Promise<{ name: string; address: string }>;
}

const ACTS = { start: 'started', stop: 'stopped', restart: 'restarted', remove: 'removed' } as const;
export type ChangeAct = keyof typeof ACTS;

const USUAL_LINES = 100;
const MOST_LINES = 2000;
/** Of one answer, in characters. The beginning and the end say the most. */
const LONGEST = 30_000;

const container = { type: 'string', description: 'The name of the container, as list_containers gives it' };

export function containerTools(containers: Containers): Tool[] {
  return [
    {
      name: 'list_containers',
      title: 'List containers',
      description: 'The containers of this project: their names, images, whether they run, and the ports that they publish.',
      isReading: true,
      input: { properties: {} },
      async call() {
        const all = await containers.list();
        return all.map(({ name, image, status, ports, isHere }) => [`${name}${isHere ? ' (you are in this one)' : ''}: ${image}, ${status}`, ...ports].join(', ')).join('\n') || 'There are no containers.';
      },
    },
    {
      name: 'read_logs',
      title: 'Read logs',
      description: 'What the program of a container has written last.',
      isReading: true,
      input: { properties: { container, lines: { type: 'integer', minimum: 1, maximum: MOST_LINES, description: `How many lines. The default is ${USUAL_LINES}` } }, required: ['container'] },
      async call({ container, lines }, signal) {
        const text = await containers.logs(String(container), Math.min(Number(lines) || USUAL_LINES, MOST_LINES), signal);
        return shorten(text) || 'It has written nothing.';
      },
    },
    {
      name: 'run_in_container',
      title: 'Run in a container',
      description: 'Runs a command in another container of this project, with its shell, and returns what it writes. For the container that you are in, use your own shell. The person is asked first.',
      input: { properties: { container, command: { type: 'string', description: 'For /bin/sh' } }, required: ['container', 'command'] },
      async call({ container, command }, signal) {
        let text = '';
        // More than enough to cut something out of the middle, and a program can write without end.
        const code = await containers.run(String(container), String(command), (more) => (text = shorten(text + more, 2 * LONGEST)), signal);
        return `${shorten(text)}${text && !text.endsWith('\n') ? '\n' : ''}Exit code ${code}`;
      },
    },
    {
      name: 'change_container',
      title: 'Change a container',
      description: 'Starts, stops, restarts or removes a container of this project. Removing it stops it first, and its volumes stay. The person is asked first.',
      input: { properties: { container, action: { type: 'string', enum: Object.keys(ACTS) } }, required: ['container', 'action'] },
      async call({ container, action }, signal) {
        if (!Object.hasOwn(ACTS, String(action))) throw new Error(`There is no action ${action}`);
        await containers.change(String(container), action as ChangeAct, signal);
        return `${container} is ${ACTS[action as ChangeAct]}.`;
      },
    },
    {
      name: 'make_container',
      title: 'Make a container',
      description: 'Starts a new container of this project from an image, for example a database. It goes on until somebody stops it. The person is asked first.',
      input: {
        properties: {
          image: { type: 'string', description: 'For example redis:8' },
          name: { type: 'string', pattern: NAME.source, description: 'A short name. Other containers of the project reach it with this name: redis' },
          command: { type: 'string', description: 'For /bin/sh, in place of what the image runs' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Its variables' },
        },
        required: ['image', 'name'],
      },
      async call({ image, name, command, env }, signal) {
        if (!NAME.test(String(name))) throw new Error('A name has small letters, digits and hyphens');
        const variables = Object.fromEntries(Object.entries((env ?? {}) as Record<string, unknown>).map(([key, value]) => [key, String(value)]));
        const made = await containers.create({ image: String(image), name: String(name), env: variables, ...(command !== undefined && { command: String(command) }) }, signal);
        return `${made.name} runs. ${made.address}`;
      },
    },
  ];
}

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

function shorten(text: string, longest = LONGEST): string {
  if (text.length <= longest) return text;
  const half = Math.floor(longest / 2);
  return `${text.slice(0, half)}\n[… ${text.length - 2 * half} characters are missing here …]\n${text.slice(-half)}`;
}
