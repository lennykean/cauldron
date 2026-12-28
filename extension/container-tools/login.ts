// The variables that somebody's login shell sets, for the programs that no shell starts.
//
// Much puts itself into `PATH` with a line in `.profile` or `.bashrc`: uv, rustup, nvm, SDKMAN. A shell reads it, but an
// extension or an agent that starts `cargo` has no shell. VS Code asks one for its variables before it starts extensions,
// and so do we, with the same arguments: `getResolvedShellEnv` in its platform/shell/node/shellEnv.ts. `userEnvProbe` in
// `devcontainer.json` can say how.
//
// Keys and passwords can be among them, so nothing here may write what the shell answers into a log or a message.
// `core/crates/environments/src/login.rs` follows the same rules for devcontainer setup commands; keep both in sync.

import type { CauldronClient, DockerClient, Environment } from '@cauldron/api-client';
import { startProgram, type Order } from './src/programs.ts';

type Variables = Record<string, string>;
export type Probe = NonNullable<Environment['userEnvProbe']>;

export interface LoginOrder extends Omit<Order, 'command' | 'env'> {
  shell: string;
  probe: Exclude<Probe, 'none'>;
  env: Variables;
}

/** VS Code gives a shell as long, in milliseconds. */
const PATIENCE = 10_000;
/** They belong to the shell that was asked, or to the terminal that a program gets later. */
const ITS_OWN = ['_', 'PWD', 'OLDPWD', 'SHLVL', 'HOME', 'TERM', 'COLORTERM', 'XDG_RUNTIME_DIR', 'VSCODE_RESOLVING_ENVIRONMENT'];

/** Asks the shell. Without an answer, it fails and says why. The error has a `code` if there is no such shell. */
export async function askLoginShell(docker: DockerClient, cauldron: CauldronClient, { shell, probe, env, ...order }: LoginOrder, patience = PATIENCE): Promise<Variables> {
  const mark = crypto.randomUUID();
  // The full path, because many people have an alias with this name. Whatever a shell prints before is not between the marks.
  const text = `printf ${mark}; /bin/cat /proc/self/environ; printf ${mark}`;
  // People look for this variable in their files, to leave out what waits for a key.
  const program = startProgram(docker, cauldron, { ...order, command: [shell, ...argumentsFor(shell, probe), text], env: { ...env, VSCODE_RESOLVING_ENVIRONMENT: '1' } });
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    program.kill('SIGKILL');
    late.reject(new Error(`${shell} was not ready after ${patience / 1000} seconds. Something in ${startFilesOf(shell)} may wait or ask.`));
  }, patience);
  const read = async () => {
    const [printed] = await Promise.all([new Response(program.stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(), program.stderr.cancel(), program.stdin.close(), program.ended]);
    const [, found] = printed.split(mark);
    if (found === undefined) throw new Error(`${shell} ended before it could say its variables. Something in ${startFilesOf(shell)} may end it.`);
    return variablesIn(found);
  };
  try {
    return await Promise.race([read(), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

const nameOf = (shell: string) => shell.slice(shell.lastIndexOf('/') + 1);

function argumentsFor(shell: string, probe: LoginOrder['probe']): string[] {
  const [isLogin, isInteractive] = [probe !== 'interactiveShell', probe !== 'loginShell'];
  if (/^(pwsh|powershell)(-preview)?$/.test(nameOf(shell))) return [...(isLogin ? ['-Login'] : []), '-Command'];
  // It takes `-l` only alone, and reads the same files without it.
  if (/^t?csh$/.test(nameOf(shell))) return [isInteractive ? '-ic' : '-c'];
  return [...(isInteractive ? ['-i'] : []), ...(isLogin ? ['-l'] : []), '-c'];
}

/** Where somebody has to look. */
function startFilesOf(shell: string): string {
  const files: Record<string, string> = {
    bash: '~/.bash_profile, ~/.profile or ~/.bashrc',
    zsh: '~/.zprofile or ~/.zshrc',
    fish: '~/.config/fish/config.fish',
  };
  return files[nameOf(shell)] ?? (/^(sh|ash|dash)$/.test(nameOf(shell)) ? '/etc/profile or ~/.profile' : 'its start files');
}

function variablesIn(text: string): Variables {
  const entries = text.split('\0').flatMap((entry): [string, string][] => {
    const at = entry.indexOf('=');
    return at > 0 && !ITS_OWN.includes(entry.slice(0, at)) ? [[entry.slice(0, at), entry.slice(at + 1)]] : [];
  });
  return Object.fromEntries(entries);
}

/**
 * All folders of both, in the order of the shell. `/etc/profile` in Debian sets `PATH` again, and what the image has put
 * there, such as `/usr/local/go/bin`, would be gone.
 */
export function joinPaths(shell: string, container: string): string {
  const folders = shell.split(':').filter(Boolean);
  let next = 0;
  for (const folder of container.split(':')) {
    const at = folders.indexOf(folder);
    if (at === -1) folders.splice(next++, 0, folder);
    else next = at + 1;
  }
  return folders.join(':');
}
