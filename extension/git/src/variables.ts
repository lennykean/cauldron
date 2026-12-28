// The variables for a program that Git starts.

import { EDITOR } from './edit.ts';

/** The helper in the container that forwards Git prompts to the editor. */
const ASKPASS = '/opt/cauldron/libexec/askpass';

/**
 * Only what is different from the container's own variables: they are the same for every program. VS Code's own
 * programs for logins and commit messages need Node, so the ones of Cauldron take their place.
 */
export function variablesFor(wanted: Record<string, string | undefined>, own: Readonly<Record<string, string>>): Record<string, string | undefined> {
  const variables: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(wanted)) {
    if (value !== own[name] && !name.startsWith('VSCODE_GIT_') && !name.startsWith('ELECTRON_')) variables[name] = value;
  }
  if (variables.GIT_ASKPASS) variables.GIT_ASKPASS = ASKPASS;
  if (variables.SSH_ASKPASS) variables.SSH_ASKPASS = ASKPASS;
  if (variables.GIT_EDITOR) variables.GIT_EDITOR = EDITOR;
  // Git fetches now and then on its own. Nobody expects a question then. Helpers for logins know the last variable
  // from Git Credential Manager: they give what they have, and do not ask.
  if (wanted.VSCODE_GIT_FETCH_SILENT) Object.assign(variables, { GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: '0' });
  return variables;
}
