// The agent package must match the container's CPU architecture and C library.

import type { AgentKind } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { AGENT_HEADER, MCP_PATH, SESSION_HEADER } from '../../agents/src/cauldron.ts';
import type { Surroundings } from '../place.ts';

export interface Agent extends AgentKind {
  command: string;
  /** What it calls itself in the Program Status Protocol. */
  app: string;
  /** Where it comes from, if the container does not have it: a package of npm, and the program in it. */
  package(system: System): { name: string; file: string };
  /** Without `editor`, it works on its own. */
  variables(surroundings: Surroundings, editor?: EditorAddress): Record<string, string>;
  /** True when the agent reports prompt submissions itself via hooks instead of terminal Enter. */
  reportsPrompt?: boolean;
  /** So that it finds the MCP server of Cauldron. `session` is the name under which that one knows it. */
  arguments(editor: EditorAddress, session: string): string[];
}

/** Where agents in the container of the window find the editor. */
export interface EditorAddress {
  port: number;
  token: string;
  /** Where programs in terminals reach the editor: see src/open-page.ts. */
  socket: string;
}

/** Everybody in the container can read the arguments of a program, so the token is in a variable. */
export const TOKEN = 'CAULDRON_EDITOR_TOKEN';

/** What a program has to be made for. */
export interface System {
  architecture: 'arm64' | 'x64';
  /** Alpine and others have musl in the place of glibc. */
  isMusl: boolean;
}

export const AGENTS: readonly Agent[] = [
  {
    id: 'claude',
    name: 'Claude Code',
    icon: 'claude',
    command: 'claude',
    app: 'claude-code',
    reportsPrompt: true,
    package: ({ architecture, isMusl }) => ({ name: `@anthropic-ai/claude-code-linux-${architecture}${isMusl ? '-musl' : ''}`, file: 'claude' }),
    variables: ({ user }, editor) => ({
      // As root, it only works in a sandbox, and a container is one.
      ...(user === 'root' && { IS_SANDBOX: '1' }),
      ...(editor && { CLAUDE_CODE_SSE_PORT: String(editor.port), [TOKEN]: editor.token }),
    }),
    arguments({ port }, session) {
      const headers = { Authorization: `Bearer \${${TOKEN}}`, [SESSION_HEADER]: session, [AGENT_HEADER]: 'Claude Code' };
      const servers = { cauldron: { type: 'http', url: `http://127.0.0.1:${port}${MCP_PATH}`, headers } };
      const settings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: `/opt/cauldron/libexec/tell-editor --quiet agent-prompt ${session}` }] }],
        },
      };
      // It does not ask before it uses these: Cauldron itself does, where that is necessary.
      return ['--mcp-config', JSON.stringify({ mcpServers: servers }), '--allowedTools', 'mcp__cauldron', '--settings', JSON.stringify(settings)];
    },
  },
];

/** Only the built-in preset with its original executable may receive editor access. */
export function integrated(id: string, command: string, path: string, home: string): boolean {
  if ((id !== 'claude' && id !== 'codex') || command !== id) return false;
  // Match the complete path and version format used by previousPrograms in install.ts.
  if (id === 'claude' && /^\/opt\/cauldron-agents\/claude\/\d[\w.+-]*\/claude$/.test(path)) return true;
  return ['/usr/local/bin', '/usr/bin', '/bin', `${home}/.local/bin`, `${home}/bin`, `${home}/.npm-global/bin`, `${home}/.bun/bin`, `${home}/.cargo/bin`]
    .some((folder) => path === `${folder}/${id}`);
}

/** Codex reads the bearer token from its environment, never from the command line. */
export function codexArguments({ port }: EditorAddress, session: string): string[] {
  const url = `http://127.0.0.1:${port}${MCP_PATH}`;
  const headers = `{ "${SESSION_HEADER}" = "${session}", "${AGENT_HEADER}" = "Codex" }`;
  return ['-c', `mcp_servers.cauldron={ url = "${url}", bearer_token_env_var = "${TOKEN}", http_headers = ${headers} }`];
}
