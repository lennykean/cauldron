// Connects the coding agents in the container of the window with the editor. An agent finds the editor at a port
// of its own container, which nobody outside can reach: see "The link to the editor" in cli/tools/README.md.

import * as vscode from 'vscode';
import { ApiError, type CauldronClient, type Listening, type ProgramConnection } from '@cauldron/api-client';
import type { DockerStore } from '@cauldron/shared';
import { EditorLink } from '../../../../cli/tools/editor-link.ts';
import { serve } from '../../../../machine/src/http-server.ts';
import { valueOf } from '../../../../machine/src/http.ts';
import type { WebSocketConnection } from '../../../../machine/src/websocket.ts';
import { claudeServer, lockFile, TOKEN_HEADER } from '../../../agents/src/claude.ts';
import { AGENT_HEADER, cauldronServer, MCP_PATH, SESSION_HEADER } from '../../../agents/src/cauldron.ts';
import type { Containers } from '../../../agents/src/containers.ts';
import type { McpServer } from '../../../agents/src/mcp.ts';
import type { EditorAddress } from '../../agents/kinds.ts';
import type { Environment } from '../../api.ts';
import { openCode } from '../code-command.ts';
import { openPage } from '../open-page.ts';
import { randomText } from '../random.ts';
import { ChangesInEditor } from './changes.ts';
import { VisibleEditor } from './editor.ts';
import { ProjectLink, type RunningLink } from './link.ts';
import { MarksInEditor } from './marks.ts';
import { registerEditor } from './registration.ts';

const LINK = '/opt/cauldron/libexec/editor-link';
/** In the memory of the project. An agent that goes on after a reload looks for the editor where it was. */
const ADDRESS = 'agents.address';
/** How long an agent that is connected can still see the editor after somebody has taken that back. In milliseconds. */
const LOOKS_EVERY = 2000;

export interface AgentsAround {
  offer(address?: EditorAddress): void;
  marks: MarksInEditor;
  /** What the agent with this name can reach. Not there if the window is in no project. */
  containersFor?(agent: string, session: string): Containers;
  /** Where the programs of terminals look for the editor. */
  socket: string;
  canSuspend: boolean;
  /** Rejects if agents may not see the editor, with the reason for them. */
  maySee?(): Promise<void>;
}

/** Delays (ms) before assuming another live process holds the socket and taking a fresh one. */
const SOCKET_RETRIES = [150, 300];
const newSocket = () => `/tmp/cauldron-${randomText()}.sock`;

class SingleSocketOnly extends Error {}

async function openLink(environment: Environment, socket: string, runtime?: string): Promise<RunningLink> {
  const program = environment.spawn(LINK, runtime ? [socket, runtime] : [socket]);
  let stderr = '';
  const reader = program.stderr.getReader();
  const readErrors = (async () => {
    const decoder = new TextDecoder();
    for (let next; !(next = await reader.read()).done; ) stderr += decoder.decode(next.value, { stream: true });
  })().catch(() => {});
  const hasEnded = program.ended.then(async ({ code }) => {
    await readErrors;
    if (runtime && code === 2 && stderr.trim() === 'Usage: editor-link SOCKET') throw new SingleSocketOnly(stderr.trim());
    throw new Error(`${LINK} has ended with ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
  });
  hasEnded.catch(() => {});
  try {
    const link = await Promise.race([EditorLink.open({ readable: program.stdout, writable: program.stdin }), hasEnded]);
    void reader.cancel().catch(() => {});
    return { link, ended: program.ended };
  } catch (error) {
    // When editor-link exits early, stdout often closes before program.ended, so wait for its exit message.
    await Promise.race([hasEnded, new Promise((resolve) => setTimeout(resolve, 2000))]);
    throw error;
  }
}

async function bindLink(environment: Environment, wantedSocket: string, signal: AbortSignal, runtime?: string): Promise<{ current: RunningLink; socket: string }> {
  let socket = wantedSocket;
  for (const wait of [...SOCKET_RETRIES, undefined]) {
    signal.throwIfAborted();
    try {
      return { current: await openLink(environment, socket, runtime), socket };
    } catch (error) {
      // musl formats EADDRINUSE as "Address in use (os error 98)", glibc as "Address already in use".
      if (!/Address (?:already )?in use|\(os error 98\)/i.test(String(error))) throw error;
      if (wait !== undefined) {
        // A fast reload can race the old editor-link closing before it unlinks the socket.
        await new Promise((resolve) => setTimeout(resolve, wait));
      } else {
        signal.throwIfAborted();
        socket = newSocket();
        return { current: await openLink(environment, socket, runtime), socket };
      }
    }
  }
  throw new Error('unreachable');
}

/** A rapid Stop and Start keeps this editor mounted, but ends both guest processes. */
export function followAgents(cauldron: CauldronClient, environment: Environment, memory: vscode.Memento, around: AgentsAround & { store: DockerStore; signal: AbortSignal }) {
  const { store, signal } = around;
  signal.throwIfAborted();
  let run = -1;
  let held: string | undefined;
  let current: AbortController | undefined;
  let connection: Awaited<ReturnType<typeof connectAgents>> | { error: unknown } | undefined;
  let ready = Promise.resolve();
  const follow = () => {
    const now = store.getSnapshot().starts.get(environment.container) ?? 0;
    // Nothing may start between confirmation and the checkpoint itself.
    if (now === run || held !== undefined || signal.aborted) return;
    run = now;
    current?.abort();
    const next = new AbortController();
    current = next;
    ready = ready.then(async () => {
      if (next.signal.aborted) return;
      try {
        const connected = await connectAgents(cauldron, environment, memory, around, next.signal);
        if (!next.signal.aborted) connection = connected;
      } catch (error) {
        if (next.signal.aborted) return;
        console.error('Agents do not find the editor', error);
        around.offer();
        // A missing tool on the original image leaves nothing to park. A failed replacement must refuse capture.
        if (connection) connection = { error };
      }
    });
  };
  const unsubscribe = store.subscribe(follow);
  signal.addEventListener('abort', () => {
    unsubscribe();
    current?.abort();
  }, { once: true });
  follow();
  const capture = async (id: string, hold: boolean) => {
    if (hold && held !== undefined) {
      // ProjectLink transfers ownership before checking for late clients.
      held = id;
    } else if (!hold && held !== undefined) {
      if (id !== held) return;
      held = undefined;
      follow();
    }
    let opening: Promise<void>;
    do {
      opening = ready;
      await opening;
    } while (opening !== ready);
    signal.throwIfAborted();
    if (connection && 'error' in connection) {
      if (hold) throw connection.error;
      return;
    }
    await connection?.capture(id, hold);
    if (hold) {
      if (opening !== ready) throw new Error('Editor connection changed.');
      held = id;
    }
  };
  // A checkpoint timeout can release a hold before the guest has answered it.
  let turn = Promise.resolve();
  return (id: string, hold: boolean) => {
    const result = turn.then(() => capture(id, hold));
    turn = result.catch(() => {});
    return result;
  };
}

/** Resolves when agents that start from now on find the editor. */
export async function connectAgents(cauldron: CauldronClient, environment: Environment, memory: vscode.Memento, around: AgentsAround, signal?: AbortSignal) {
  const over = new AbortController();
  const owned: vscode.Disposable[] = [];
  const dispose = () => {
    signal?.removeEventListener('abort', dispose);
    over.abort();
    for (const item of owned.splice(0)) item.dispose();
  };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', dispose, { once: true });
  try {
    const capture = await prepare(cauldron, environment, memory, around, over, owned);
    return { capture, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

async function prepare(cauldron: CauldronClient, environment: Environment, memory: vscode.Memento, { offer, marks, socket: wantedSocket, canSuspend, containersFor, maySee }: AgentsAround, over: AbortController, owned: vscode.Disposable[]) {
  let clients = 0;
  const editor = new VisibleEditor(environment.folder);
  owned.push(editor);
  const before = memory.get<Pick<EditorAddress, 'port' | 'token'>>(ADDRESS);
  const token = before?.token ?? randomText();
  /** By the name of the session. */
  const servers = new Map<string, McpServer>();
  const serverFor = (id: string, agent: string) => {
    const server = servers.get(id) ?? cauldronServer(editor, { id, agent }, (answer) => marks.add(answer), containersFor?.(agent, id), maySee);
    servers.set(id, server);
    return server;
  };
  /** Those of Claude Code hear by themselves what is selected. */
  const listeners = new Set<WebSocketConnection>();
  owned.push({ dispose: () => { for (const socket of listeners) socket.close(); } });
  let isAllowed = true;
  const look = async () => {
    isAllowed = !maySee || (await maySee().then(() => true, () => false));
    if (!isAllowed) for (const socket of listeners) socket.close();
  };
  await look();
  over.signal.throwIfAborted();
  const follow = (socket: WebSocketConnection) => {
    if (over.signal.aborted) return socket.close();
    listeners.add(socket);
    void look();
    claudeServer(editor).useSocket(socket, () => listeners.delete(socket));
  };
  const answer = (connection: ProgramConnection) => {
    clients++;
    void serve(connection, {
      async answer(request) {
        const { target, headers } = request;
        if (target !== MCP_PATH) return new Response('There is nothing here\n', { status: 404 });
        if (valueOf(headers, 'authorization') !== `Bearer ${token}`) return new Response('The token is wrong\n', { status: 401 });
        if (over.signal.aborted || owner.parked) return new Response('Editor unavailable\n', { status: 503 });
        return serverFor(valueOf(headers, SESSION_HEADER) ?? '', valueOf(headers, AGENT_HEADER) ?? 'An agent').answerRequest(request);
      },
      connect: ({ headers }) => (valueOf(headers, TOKEN_HEADER) === token && isAllowed && !over.signal.aborted && !owner.parked ? follow : null),
    }).catch((error) => console.error('An agent lost the editor', error)).finally(() => clients--);
  };

  // The engine has the port, because it knows from which container somebody comes: others can have the same localhost.
  const listen = (port: number) => cauldron.listen(environment.container, { port }, over);
  const listening = await listen(before?.port ?? 0).catch((error) => {
    // Another window of the same project has it.
    if (error instanceof ApiError && error.code === 'EADDRINUSE') return listen(0);
    throw error;
  });
  over.signal.throwIfAborted();
  const port = listening.port!;
  if (!before) await memory.update(ADDRESS, { port, token });

  // If this image lacks the registration tool, keep the original command link.
  // Its PID must then remain live, so a checkpoint cannot park that link.
  const registration = new AbortController();
  const registered = canSuspend ? await registerEditor(cauldron, environment, AbortSignal.any([over.signal, registration.signal])).catch((error) => {
    over.signal.throwIfAborted();
    console.error('Cannot register an editor for checkpoints', error);
    return undefined;
  }) : undefined;
  over.signal.throwIfAborted();
  // The public path is part of every surviving terminal's environment. Only the
  // private target changes on a periodic checkpoint, never the disk-backed alias.
  const runtime = registered ? `/dev/shm/cauldron-${randomText()}.sock` : undefined;
  const { current, socket } = await bindLink(environment, wantedSocket, over.signal, runtime).catch((error) => {
    over.signal.throwIfAborted();
    // Both Start and Resume keep the tools image mounted when the project was created.
    // An older editor-link owns its own registration and cannot report when it is idle.
    if (!(error instanceof SingleSocketOnly)) throw error;
    registration.abort();
    return bindLink(environment, wantedSocket, over.signal);
  });
  if (over.signal.aborted) {
    current.link.close();
    over.signal.throwIfAborted();
  }
  const legacy = registration.signal.aborted;
  const pid = legacy ? undefined : registered;
  const owner = new ProjectLink(current, () => openLink(environment, socket, runtime), handle, () => !pid || clients !== 0 || listeners.size !== 0);
  owned.push(owner);
  const changes = new ChangesInEditor(environment.folder, owner);
  owned.push(changes);
  function handle(link: EditorLink) {
    link.handle('xdg-open', openPage);
    link.handle('code', openCode);
    link.handle('agent-prompt', async ({ arguments: [session] }) => {
      if (session) await changes.snapshot(session, 2000);
      return 0;
    });
  }
  handle(current.link);
  const file = `${environment.home}/.claude/ide/${port}.lock`;
  // The token is for this user only.
  const script = 'umask 077; mkdir -p "${1%/*}" && chmod 700 "${1%/*}" && cat > "$1"';
  const input = lockFile({ port, token, pid: pid ?? current.link.pid, folders: editor.folders });
  try {
    const { exit, errors } = await current.link.run(['/bin/sh', '-c', script, 'sh', file], { input });
    if (exit !== 0) console.error(`${file}: ${new TextDecoder().decode(errors)}`);
  } catch (error) {
    // Terminal commands can still use the socket without IDE discovery.
    console.error(`Cannot announce the editor in ${file}`, error);
  }
  over.signal.throwIfAborted();
  const clock = setInterval(() => listeners.size > 0 && void look(), LOOKS_EVERY);
  owned.push({ dispose: () => clearInterval(clock) });
  void answerAll(listening, answer).catch((error) => over.signal.aborted || console.error('Agents do not find the editor any more', error));
  offer({ port, token, socket });
  return async (id: string, hold: boolean) => {
    over.signal.throwIfAborted();
    if (legacy && hold) throw new Error('Close the environment editor before suspending.');
    await owner.capture(id, hold);
    over.signal.throwIfAborted();
  };
}

async function answerAll({ connections }: Listening, answer: (connection: ProgramConnection) => void): Promise<void> {
  const reader = connections.getReader();
  for (let next; !(next = await reader.read()).done; ) answer(next.value);
}
