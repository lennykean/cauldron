// Which programs run that somebody could want to debug.

import { posix } from 'node:path';
import type { MachineProcess } from '@cauldron/api-client';

/** A process, with what only its container knows. */
export interface Process extends Pick<MachineProcess, 'pid' | 'parent' | 'command' | 'listening'> {
  /** The file that runs, such as `/usr/local/bin/node`. Nothing if nobody could look. */
  file?: string;
  /** The folder in which it works. */
  cwd?: string;
}

export interface Program {
  language: 'node' | 'python';
  pid: number;
  /**
   * Those that started it, and start it again when a file changes, such as `node --watch`. They run in the same
   * language.
   */
  watchers: number[];
  /** `server.js`, as somebody would call it. */
  name: string;
  /** The file that the program begins with, unless it is a module of Python or no file at all. */
  script: string | undefined;
  cwd: string | undefined;
  /** The ports on which it waits, without that of its inspector. */
  ports: number[];
  /** Where debugpy waits, if somebody has started the program with it. */
  debugpy?: number;
}

/** They only start others. */
const PACKAGE_MANAGERS = /^(npm|npx|pnpm|yarn|bun|corepack|uv|uvx|poetry|pipenv|pdm)\b|\/(npm|npx|yarn|pnpm|corepack)(-cli)?(\.[cm]?js)?(\s|$)/;
/** What Python's `multiprocessing` starts for itself. */
const HELPS_PYTHON = /multiprocessing\.(resource_tracker|semaphore_tracker|forkserver) import/;
/** The part of debugpy that has a process of its own. It listens for the debugger. */
const DEBUGPY = /\/debugpy\/adapter\b.* --port (\d+)/;
/** `python -m debugpy --listen 5678 -m uvicorn main:app` is uvicorn. */
const withoutDebugpy = (command: string) => command.replace(/ -m debugpy( --(listen|connect|log-to|configure-\w+) \S+| --\S+)* /, ' ');
/** Language servers and others that talk to an editor. */
const SERVES_EDITOR = /\s--?(stdio|lsp)\b/;

export function findPrograms(all: Process[]): Program[] {
  const processes = all.filter(({ command }) => !DEBUGPY.test(command)).map((process) => ({ ...process, command: withoutDebugpy(process.command) }));
  const debugpy = debuggersIn(all);
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const programs = new Map(processes.flatMap((process) => {
    const language = languageOf(process);
    return language && !PACKAGE_MANAGERS.test(process.command) && !SERVES_EDITOR.test(process.command) && !HELPS_PYTHON.test(process.command) && !isLine(process) ? [[process.pid, language]] : [];
  }));
  const parentOf = ({ pid, parent }: Process) => (programs.get(parent) === programs.get(pid) ? byPid.get(parent) : undefined);
  /**
   * Who has others in the same language below it, and does nothing itself that anybody could reach. Servers in Python
   * open the port, and only the others answer there: uvicorn with --reload, gunicorn, and Flask, which starts itself again.
   */
  const watchers = new Set([...programs.keys()].flatMap((pid) => {
    const parent = parentOf(byPid.get(pid)!);
    const onlyStarts = parent && (portsOf(parent).length === 0 || (programs.get(pid) === 'python' && (SERVES_PYTHON.test(nameOf(parent)) || parent.command === byPid.get(pid)!.command)));
    return onlyStarts ? [parent.pid] : [];
  }));
  return [...programs].filter(([pid]) => !watchers.has(pid)).map(([pid, language]) => {
    const process = byPid.get(pid)!;
    const above: number[] = [];
    for (let parent = parentOf(process); parent; parent = parentOf(parent)) above.push(parent.pid);
    return { language, pid, watchers: above, name: nameOf(STARTED_BY_PYTHON.test(process.command) && above.length ? byPid.get(above[0]!)! : process), script: scriptOf(process), cwd: process.cwd, ports: portsOf(process), ...(language === 'python' && debugpy([pid, ...above])) };
  });
}

/** Which programs have debugpy. It also takes care of those that they start. */
function debuggersIn(all: Process[]): (pids: number[]) => { debugpy?: number } {
  const adapters = all.flatMap(({ command, listening }) => {
    const port = Number(DEBUGPY.exec(command)?.[1]);
    return listening.some((one) => one.port === port) ? [port] : [];
  });
  const commands = new Map(all.map(({ pid, command }) => [pid, command]));
  return (pids) => {
    const wanted = pids.map((pid) => Number(/ -m debugpy\b.*? --listen (?:\S+:)?(\d+)/.exec(commands.get(pid)!)?.[1])).find((port) => adapters.includes(port));
    // The code can also call `debugpy.listen`. If there is only one, there is no doubt which program it is.
    const port = wanted ?? (adapters.length === 1 ? adapters[0] : undefined);
    return port === undefined ? {} : { debugpy: port };
  };
}

/** Programs can write anything into their command line, so the file says more. */
function languageOf({ command, file }: Process): Program['language'] | undefined {
  const name = posix.basename(file ?? command.split(' ')[0]!);
  return /^node(js)?\d*$/.test(name) ? 'node' : /^python[\d.]*$/.test(name) ? 'python' : undefined;
}

const portsOf = ({ command, listening }: Process) => {
  const inspector = Number(/--inspect(?:-brk|-wait)?(?:=(?:\S*:)?(\d+))?/.exec(command)?.[1] ?? 9229);
  return [...new Set(listening.filter(({ protocol, port }) => protocol === 'tcp' && port !== inspector).map(({ port }) => port))];
};

/** `python -c 'print(1)'` has no file in which it could stop. */
function isLine({ command }: Process): boolean {
  const { args, at } = startOf(command);
  return args[at] === '-c' && !STARTED_BY_PYTHON.test(command);
}

/** `multiprocessing` has started it, and its command says nothing about the program. */
const STARTED_BY_PYTHON = / -c .*from multiprocessing/;
/** Servers that have others do the work, as soon as they have started some. */
const SERVES_PYTHON = /^(uvicorn|fastapi|hypercorn|gunicorn|granian)\b/;

/** Options that come with a second word. */
const PAIRS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '-W', '-X']);

/** Where in its arguments the program begins: a file, `-m` or `-e`. -1 if it has given itself a title. */
function startOf(command: string): { args: string[]; at: number } {
  const [program = '', ...args] = command.split(' ');
  let at = 0;
  while (at < args.length && args[at]!.startsWith('-') && !['-m', '-c', '-e', '-p'].includes(args[at]!)) at += PAIRS.has(args[at]!) ? 2 : 1;
  return { args, at: IS_LANGUAGE.test(program) && at < args.length ? at : -1 };
}

const IS_LANGUAGE = /(^|\/)(node(js)?|python)[\d.]*$/;

function scriptOf({ command, cwd }: Process): string | undefined {
  const { args, at } = startOf(command);
  const script = args[at];
  return !script || script.startsWith('-') || (!cwd && !script.startsWith('/')) ? undefined : posix.resolve(cwd ?? '/', script);
}

function nameOf({ command }: Process): string {
  const { args, at } = startOf(command);
  const script = args[at];
  const program = posix.basename(command.split(' ')[0]!);
  // A title that the program has given itself, or no program at all.
  if (!script) return IS_LANGUAGE.test(program) ? program : command;
  if (script === '-m') return args.slice(at + 1).join(' ');
  if (script.startsWith('-')) return `${program} ${script}`;
  return [posix.basename(script), ...args.slice(at + 1)].join(' ');
}

/**
 * Does this program run the file? It does if both are in the same package, so a server does not belong to the code of
 * the front end next to it. What only came with a package, such as Vite, runs no code of the project.
 */
export async function isFrom(file: string, { language, script, cwd }: Program, exists: (path: string) => Promise<boolean>): Promise<boolean> {
  if (language === 'node' && (!script || script.includes('/node_modules/'))) return false;
  if (script === file) return true;
  // A command such as `uvicorn`, a module, or a process of its own: they run the code of the folder in which they work.
  const isCommand = language === 'python' && (!script || /\/bin\/[^/]+$/.test(script));
  const start = isCommand ? cwd : posix.dirname(script!);
  if (!start || /\/(node_modules|site-packages)\//.test(file)) return false;
  let folder = start;
  const hasPackage = async () => (await Promise.all(PACKAGE[language].map((name) => exists(posix.join(folder, name))))).includes(true);
  while (folder !== '/' && !(await hasPackage())) folder = posix.dirname(folder);
  return file.startsWith(`${folder === '/' ? start : folder}/`);
}

/** Files that only the folder of a package has. */
const PACKAGE = { node: ['package.json'], python: ['pyproject.toml', 'setup.py', 'requirements.txt', 'manage.py', 'Pipfile'] };
