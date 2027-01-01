import { DEFAULT_HARNESS_ADAPTERS } from '../../../editor/web/agent-preferences-model.ts';

/** Where agents in the container of the window find the editor. */
export interface EditorAddress {
  port: number;
  token: string;
  /** Where programs in terminals reach the editor: see src/open-page.ts. */
  socket: string;
}

/** For cli/tools/files/libexec/editor-mcp. */
export const editorVariables = ({ port, token }: EditorAddress, session: string, agent: string): Record<string, string> => ({
  CAULDRON_EDITOR_TOKEN: token, CAULDRON_EDITOR_PORT: String(port), CAULDRON_EDITOR_SESSION: session, CAULDRON_EDITOR_AGENT: agent,
});

/** Only a preset with its original executable may receive editor access. */
export function mayUseEditor(id: string, command: string, path: string, home: string): boolean {
  if (!DEFAULT_HARNESS_ADAPTERS.some((preset) => preset.id === id && preset.command === command && preset.supportsMcp)) return false;
  return ['/usr/local/bin', '/usr/bin', '/bin', `${home}/.local/bin`, `${home}/bin`, `${home}/.npm-global/bin`, `${home}/.opencode/bin`, `${home}/.bun/bin`, `${home}/.cargo/bin`]
    .some((folder) => path === `${folder}/${command}`);
}
