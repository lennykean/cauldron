// The way of Claude Code to its editor: MCP over a WebSocket, and the editor is the server. Nobody has described it,
// so this is what version 2.1.358 does with it.
//
// It finds the port in `CLAUDE_CODE_SSE_PORT`, and the token in the file `~/.claude/ide/PORT.lock`. It needs both.

import { fileUrl, pathOf } from './addresses.ts';
import type { Editor, Problem } from './editor.ts';
import { McpServer, texts, type Tool } from './mcp.ts';

export interface LockFile {
  port: number;
  token: string;
  /** Claude Code only takes the file if this process runs. */
  pid: number;
  folders: readonly string[];
}

/** For `~/.claude/ide/PORT.lock`. */
export const lockFile = ({ token, pid, folders }: LockFile): string =>
  JSON.stringify({ pid, workspaceFolders: folders, ideName: 'Cauldron', transport: 'ws', runningInWindows: false, authToken: token });

/** Where it has the token. */
export const TOKEN_HEADER = 'x-claude-code-ide-authorization';

/**
 * When it hears for the first time what is selected. It says that it is connected before it listens to that, so once is
 * not enough: with a busy PC, the later ones count.
 */
const FIRST = [0, 500, 2000, 5000];

/** The server for one connection. `onProcess` hears which process is there, by its number in the container. */
export function claudeServer(editor: Editor, onProcess: (pid: number) => void = () => {}): McpServer {
  /** What it suggests right now, by its name for the tab. */
  const suggestions = new Map<string, AbortController>();

  /** Somebody has decided in the terminal. */
  const close = (tab: string) => {
    suggestions.get(tab)?.abort();
    suggestions.delete(tab);
  };

  const tools: Tool[] = [
    {
      name: 'openDiff',
      input: { properties: { new_file_path: { type: 'string' }, new_file_contents: { type: 'string' }, tab_name: { type: 'string' } } },
      /** The terminal asks the same, and does what is said first. */
      async call({ new_file_path, new_file_contents, tab_name }, signal) {
        const tab = String(tab_name);
        close(tab);
        const closing = new AbortController();
        suggestions.set(tab, closing);
        try {
          const decision = await editor.suggest({ path: String(new_file_path), text: String(new_file_contents) }, AbortSignal.any([signal, closing.signal]));
          return decision.isAccepted ? texts('FILE_SAVED', decision.text) : texts('DIFF_REJECTED', tab);
        } catch (error) {
          if (closing.signal.aborted) return texts('TAB_CLOSED');
          throw error;
        } finally {
          if (suggestions.get(tab) === closing) suggestions.delete(tab);
        }
      },
    },
    {
      name: 'close_tab',
      input: { properties: { tab_name: { type: 'string' } } },
      async call({ tab_name }) {
        close(String(tab_name));
        return texts('TAB_CLOSED');
      },
    },
    {
      /** With each prompt. */
      name: 'closeAllDiffTabs',
      input: {},
      async call() {
        const count = suggestions.size;
        for (const tab of [...suggestions.keys()]) close(tab);
        return texts(`CLOSED_${count}_DIFF_TABS`);
      },
    },
    {
      /** The model can use this one, too. After each change, Claude Code looks for problems that are new. */
      name: 'getDiagnostics',
      description: 'Problems that the editor has found, such as errors of the compiler and of linters.',
      isReading: true,
      input: { properties: { uri: { type: 'string', description: 'The file: URL of one file. Without it, all files.' } } },
      async call({ uri }) {
        return JSON.stringify(byFile(editor.problems(typeof uri === 'string' ? pathOf(uri) : undefined)));
      },
    },
  ];

  const timers: ReturnType<typeof setTimeout>[] = [];
  const say = () => {
    const selection = editor.selection();
    if (!selection) return;
    const { path, text, start, end } = selection;
    server.notify('selection_changed', { text, filePath: path, fileUrl: fileUrl(path), selection: { start, end, isEmpty: text === '' } });
  };
  const server: McpServer = new McpServer({
    name: 'Cauldron',
    version: '1.0.0',
    tools,
    onNotification(method, { pid }) {
      if (method !== 'ide_connected') return;
      if (typeof pid === 'number') onProcess(pid);
      for (const time of FIRST) timers.push(setTimeout(say, time));
    },
    onOpen() {
      const end = editor.onChange(say);
      return () => {
        end();
        timers.forEach(clearTimeout);
      };
    },
  });
  return server;
}

/** Puts a place into its prompt, as `@src/cart.ts#L3-7`. Lines are from 0. */
export function mention(server: McpServer, path: string, first: number, last: number): void {
  server.notify('at_mentioned', { filePath: path, lineStart: first, lineEnd: last });
}

const SEVERITIES = { error: 'Error', warning: 'Warning', info: 'Info', hint: 'Hint' } as const;

function byFile(problems: Problem[]): object[] {
  const files = Map.groupBy(problems, ({ path }) => path);
  return [...files].map(([path, problems]) => ({
    uri: fileUrl(path),
    diagnostics: problems.map(({ message, severity, start, end, source, code }) => ({ message, severity: SEVERITIES[severity], range: { start, end }, source, code })),
  }));
}
