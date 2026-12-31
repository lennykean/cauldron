// The agent package must match the container's CPU architecture and C library.

import type { AgentKind } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { DEFAULT_HARNESS_ADAPTERS } from '../../../editor/web/agent-preferences-model.ts';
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
  arguments(session: string): string[];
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

/** For cli/tools/files/libexec/editor-mcp. */
export const editorVariables = ({ port, token }: EditorAddress, session: string, agent: string): Record<string, string> => ({
  [TOKEN]: token, CAULDRON_EDITOR_PORT: String(port), CAULDRON_EDITOR_SESSION: session, CAULDRON_EDITOR_AGENT: agent,
});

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
    arguments(session) {
      const settings = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: `/opt/cauldron/libexec/tell-editor --quiet agent-prompt ${session}` }] }],
        },
      };
      // It does not ask before it uses these: Cauldron itself does, where that is necessary.
      return ['--allowedTools', 'mcp__cauldron', '--settings', JSON.stringify(settings)];
    },
  },
];

/** Only the built-in preset with its original executable may receive editor access. */
export function integrated(id: string, command: string, path: string, home: string): boolean {
  if (!DEFAULT_HARNESS_ADAPTERS.some((preset) => preset.id === id && preset.command === command && preset.supportsMcp)) return false;
  // Match the complete path and version format used by previousPrograms in install.ts.
  if (id === 'claude' && /^\/opt\/cauldron-agents\/claude\/\d[\w.+-]*\/claude$/.test(path)) return true;
  return ['/usr/local/bin', '/usr/bin', '/bin', `${home}/.local/bin`, `${home}/bin`, `${home}/.npm-global/bin`, `${home}/.opencode/bin`, `${home}/.bun/bin`, `${home}/.cargo/bin`]
    .some((folder) => path === `${folder}/${command}`);
}
