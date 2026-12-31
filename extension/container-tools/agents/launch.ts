// A launch uses the same container, user, directory and search path for lookup, installation and the terminal.
import type { AgentKind } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { DEFAULT_HARNESS_ADAPTERS, resolveHarnessPreference, validateAgentCommandText, type AgentPreferences, type HarnessAdapterMetadata, type HarnessPreference } from '../../../editor/web/agent-preferences-model.ts';
import { splitCommand } from '../../shared/src/run.ts';
import { STARTERS, type Clients, type Surroundings } from '../place.ts';
import { variables } from '../src/programs.ts';
import { installInTurn, installPackage, previousPrograms } from './install.ts';
import { AGENTS } from './kinds.ts';

export interface Choice {
  kind: AgentKind;
  settings: HarnessPreference;
}

export function choices(preferences?: AgentPreferences): Choice[] {
  const result: Choice[] = [];
  for (const adapter of DEFAULT_HARNESS_ADAPTERS) {
    const { id, name } = adapter;
    const stored = preferences?.harnesses[id];
    const settings = resolveHarnessPreference(adapter, stored);
    if (!settings.enabled || settings.removed) continue;
    result.push({ kind: { id, name, icon: id === 'claude' ? 'claude' : 'terminal' }, settings: { ...settings, command: settings.command ?? id } });
  }
  for (const saved of preferences?.commands ?? []) {
    if (!saved.enabled) continue;
    const checked = validateAgentCommandText(saved.command);
    const name = saved.name || (checked.ok ? executableName(checked.words[0]!) : 'Command');
    result.push({ kind: { id: 'saved:' + saved.id, name, icon: 'terminal' }, settings: saved });
  }
  return result;
}

export const executableName = (program: string) => program.split('/').pop() || 'Command';

export function words(command = '', args = '', env?: Record<string, string>): string[] {
  const checked = validateAgentCommandText(command, args);
  if (!checked.ok) throw new Error(checked.error);
  if (!env) return [...checked.words];
  const valueOf = (name: string) => {
    if (Object.hasOwn(env, name)) return env[name]!;
    throw new Error(`$${name} is not set in the container. Single quotes keep it as text.`);
  };
  const result = [...splitCommand(checked.command, valueOf), ...splitCommand(args, valueOf)];
  if (!result[0]) throw new Error('Command required.');
  return result;
}

export function launchEnvironment({ env, home }: Surroundings, shell = false): Record<string, string> {
  const path = env.PATH?.split(':') ?? [];
  // Keep the shell's search order intact. Agent lookups must find the program behind the starter.
  const folders = shell ? path : [...new Set(path.filter((dir) => dir && dir.replace(/\/+$/, '') !== STARTERS))];
  for (const dir of ['.local/bin', 'bin', '.npm-global/bin', '.opencode/bin', '.bun/bin', '.cargo/bin']) {
    const folder = home.replace(/\/$/, '') + '/' + dir;
    if (!folders.includes(folder)) folders.push(folder);
  }
  const result: Record<string, string> = { HOME: home, ...env, PATH: folders.join(':') };
  // Never inherit an editor integration from a login shell.
  delete result.CAULDRON_EDITOR_TOKEN;
  delete result.CLAUDE_CODE_SSE_PORT;
  delete result.CAULDRON_EDITOR_PORT;
  delete result.CAULDRON_EDITOR_SESSION;
  delete result.CAULDRON_EDITOR_AGENT;
  return result;
}

// A global npm install can put the executable outside PATH. Keep the prefix local to this launch.
function npmInstall(installer: string[], env: Record<string, string>, home: string) {
  if (executableName(installer[0]!) !== 'npm') return;
  let command: string | undefined;
  let prefix: string | undefined;
  let global = false;
  for (let i = 1; i < installer.length; i++) {
    const arg = installer[i]!;
    if (arg === '--') break;
    if (arg === '--prefix') prefix = installer[++i] ?? '';
    else if (arg.startsWith('--prefix=')) prefix = arg.slice('--prefix='.length);
    else if (arg === '-g' || arg === '--global') global = true;
    else if (!arg.startsWith('-')) command ??= arg;
  }
  if (!global || (command !== 'install' && command !== 'i')) return;
  const key = Object.keys(env).find((key) => key.toLowerCase() === 'npm_config_prefix');
  if (key) prefix ??= env[key];
  // The container user may not own npm's system prefix. Only the installer needs this override.
  if (prefix === undefined) {
    prefix = home.replace(/\/$/, '') + '/.local';
    env = { ...env, NPM_CONFIG_PREFIX: prefix };
  }
  return { env, bin: prefix && prefix.replace(/\/+$/, '') + '/bin' };
}

/** The image must have them. Without the bridge, Cauldron's own curl cannot reach the servers of the installers. */
const INSTALLER_NEEDS = ['bash', 'curl'];

// Only an unchanged preset can have an equivalent package in the managed installer.
function managedPackage(preset: HarnessAdapterMetadata, settings: HarnessPreference) {
  if (!settings.enabled || settings.removed || settings.command !== preset.command ||
      settings.installCommand !== preset.installCommand ||
      settings.installArguments !== preset.installArguments) return;
  return AGENTS.find((agent) => agent.id === preset.id && agent.command === preset.command);
}

// Only positional parameters contain external data. Ignore broken links on PATH, but keep
// permission errors and broken links at explicitly requested paths distinct from absence.
const LOOKUP = `
blocked=
for file do
  if [ -f "$file" ] && [ -r "$file" ] && [ -x "$file" ]; then printf '%s' "$file"; exit 0; fi
  if [ -e "$file" ]; then blocked=1; fi
  dir=$file
  while [ "\${dir%/*}" != "$dir" ]; do
    if [ "$0" = explicit ] && [ -L "$dir" ]; then blocked=1; break; fi
    dir=\${dir%/*}
    if [ -d "$dir" ]; then
      [ -x "$dir" ] || blocked=1
      break
    fi
  done
done
[ -z "$blocked" ] || exit 126
printf missing
exit 44`;

// Runs the MCP install command once, and keeps a note of that. If the agent has the server already but there is no note, its
// configuration is older than the container, and that is no error.
const CONNECT = `
note=$HOME/.local/state/cauldron/mcp-$1
shift
old=
if [ -r "$note" ]; then read -r old <"$note"; fi
[ "$old" != "$0" ] || exit 0
said=$("$@" 2>&1)
code=$?
if [ $code != 0 ]; then
  case $said in
  *'already exists'*) ;;
  *) old=failed ;;
  esac
  if [ "$old" ]; then printf '%s\\n' "$said" >&2; exit $code; fi
fi
mkdir -p "\${note%/*}" && printf '%s\\n' "$0" >"$note"
exit 0`;

async function execute({ docker: { exec }, gone: signal }: Clients, container: string, user: string | undefined, folder: string, Cmd: string[], env: Record<string, string>) {
  const { Id } = await exec.create(container, { Cmd, User: user, WorkingDir: folder, Env: variables(env), AttachStdout: true, AttachStderr: true, signal });
  const { output } = await exec.start(Id, { signal });
  let text = '';
  let errors = '';
  const [decoder, errorDecoder] = [new TextDecoder(), new TextDecoder()];
  for await (const { stream, data } of output) {
    if (stream === 'stdout') text += decoder.decode(data, { stream: true });
    else errors += errorDecoder.decode(data, { stream: true });
  }
  const { ExitCode, Running } = await exec.inspect(Id, { signal });
  if (Running || typeof ExitCode !== 'number') throw new Error('Command did not finish.');
  return { code: ExitCode, text: text + decoder.decode(), errors: errors + errorDecoder.decode() };
}

export async function connectAgent(clients: Clients, { container, runAs }: Surroundings, folder: string, id: string, program: string, command: string, env: Record<string, string>): Promise<void> {
  const line = words(command, '', env);
  // Without the path of the program, because an update can change it.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(line))));
  if (line[0] === id) line[0] = program;
  await installInTurn(`connect ${id} in ${container}`, clients.gone, () => {}, async () => {
    const { code, text, errors } = await execute(clients, container, runAs, folder, ['/opt/cauldron/bin/sh', '-c', CONNECT, digest.toHex(), id, ...line], env);
    if (code === 0) return;
    const reason = (errors.trim() || text.trim()).split('\n').at(-1)!.slice(0, 200);
    throw new Error(`MCP install command failed (exit code ${code})${reason && `: ${reason}`}`);
  });
}

export async function prepareCommand(
  clients: Clients, { container, runAs, env, home }: Surroundings, folder: string,
  program: string, { kind, settings }: Choice, check: () => void, onProgress: (text: string) => void,
): Promise<string> {
  const { cauldron, gone: signal } = clients;
  const { installCommand, installArguments } = settings;
  let installer: string[] | undefined;
  let problem: unknown;
  try {
    if (installCommand?.trim()) installer = words(installCommand, installArguments, env);
  } catch (error) {
    problem = error;
  }
  const npm = installer && npmInstall(installer, env, home);
  const run = (Cmd: string[], environment = env) => execute(clients, container, runAs, folder, Cmd, environment);
  const folders = env.PATH!.split(':');
  const lookup = async (target: string | string[] = program, among = folders) => {
    const search = typeof target === 'string' && !target.includes('/');
    const paths = search ? among.map((dir) => dir + '/' + target) : [target].flat();
    if (search && target === program && npm?.bin) {
      const candidate = npm.bin + '/' + program;
      if (!paths.includes(candidate)) paths.push(candidate);
    }
    const { code, text: path } = await run(['/opt/cauldron/bin/sh', '-c', LOOKUP, search ? 'lookup' : 'explicit', ...paths]);
    if (code === 44 && path === 'missing') return undefined;
    if (code === 0 && paths.includes(path)) return path;
    throw new Error(code === 126 ? 'Command is not executable.' : 'Command lookup failed.');
  };
  const prepare = async () => {
    check();
    const found = await lookup();
    if (found) return found;
    const preset = DEFAULT_HARNESS_ADAPTERS.find((adapter) => adapter.id === kind.id && adapter.command === program);
    if (preset) {
      const paths = await previousPrograms(cauldron, container, preset.id, program, signal);
      const previous = paths.length ? await lookup(paths) : undefined;
      if (previous) return previous;
    }
    if (!installer) throw problem ?? new Error('Command not found.');
    const managed = preset && managedPackage(preset, settings);
    let canInstall = true;
    for (const need of managed ? INSTALLER_NEEDS : []) canInstall &&= !!await lookup(need, folders.filter((dir) => !dir.startsWith('/opt/cauldron/')));
    check();
    let installed: string | undefined;
    if (managed && !canInstall) {
      const path = await installPackage(clients, container, managed, onProgress, check);
      installed = await lookup([path]);
    } else {
      onProgress(`Installing ${kind.name}`);
      const { code } = await run(installer, npm?.env);
      if (code !== 0) throw new Error(`Installation failed (exit code ${code}).`);
      installed = await lookup();
    }
    if (!installed) throw new Error('Command not found after installation.');
    return installed;
  };
  // A second window checks again after the first has finished.
  return installer ? installInTurn(`install ${program} in ${container}`, signal, onProgress, prepare) : prepare();
}
