// A launch uses the same container, user, directory and search path for lookup, installation and the terminal.
import type { AgentKind } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import { DEFAULT_HARNESS_ADAPTERS, resolveHarnessPreference, validateAgentCommandText, type AgentPreferences, type HarnessAdapterMetadata, type HarnessPreference } from '../../../editor/web/agent-preferences-model.ts';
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

export function words(command = '', args = ''): string[] {
  const checked = validateAgentCommandText(command, args);
  if (!checked.ok) throw new Error(checked.error);
  return [...checked.words];
}

export function launchEnvironment({ env, home }: Surroundings, shell = false): Record<string, string> {
  const path = env.PATH?.split(':') ?? [];
  // Keep the shell's search order intact. Agent lookups must find the program behind the starter.
  const folders = shell ? path : [...new Set(path.filter((dir) => dir && dir.replace(/\/+$/, '') !== STARTERS))];
  for (const dir of ['.local/bin', 'bin', '.npm-global/bin', '.opencode/bin', '.bun/bin', '.cargo/bin']) {
    const folder = home.replace(/\/$/, '') + '/' + dir;
    if (!folders.includes(folder)) folders.push(folder);
  }
  const result: Record<string, string> = { ...env, PATH: folders.join(':') };
  // Never inherit an editor integration from a login shell.
  delete result.CAULDRON_EDITOR_TOKEN;
  delete result.CLAUDE_CODE_SSE_PORT;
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

// Only a built-in npm preset can have an equivalent package in the managed installer.
function managedPackage(preset: HarnessAdapterMetadata, settings: HarnessPreference) {
  if (!settings.enabled || settings.removed || settings.command !== preset.command ||
      preset.installCommand !== 'npm' || settings.installCommand !== preset.installCommand ||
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

export async function prepareCommand(
  clients: Clients, { container, runAs, env, home }: Surroundings, folder: string,
  program: string, { kind, settings }: Choice, check: () => void, onProgress: (text: string) => void,
): Promise<string> {
  const { cauldron, docker: { exec }, gone: signal } = clients;
  const { installCommand, installArguments } = settings;
  const installer = installCommand?.trim() ? words(installCommand, installArguments) : undefined;
  const npm = installer && npmInstall(installer, env, home);
  const run = async (Cmd: string[], probe: boolean, environment = env) => {
    const { Id } = await exec.create(container, { Cmd, User: runAs, WorkingDir: folder, Env: variables(environment), AttachStdout: true, AttachStderr: true, signal });
    const { output } = await exec.start(Id, { signal });
    let path = '';
    const decoder = new TextDecoder();
    for await (const { stream, data } of output) {
      if (probe && stream === 'stdout') path += decoder.decode(data, { stream: true });
    }
    const { ExitCode, Running } = await exec.inspect(Id, { signal });
    if (Running || typeof ExitCode !== 'number') throw new Error('Command did not finish.');
    return { code: ExitCode, path: path + decoder.decode() };
  };
  const lookup = async (target: string | string[] = program) => {
    const search = typeof target === 'string' && !target.includes('/');
    const paths = search ? env.PATH!.split(':').map((dir) => dir + '/' + target) : [target].flat();
    if (search && target === program && npm?.bin) {
      const candidate = npm.bin + '/' + program;
      if (!paths.includes(candidate)) paths.push(candidate);
    }
    const { code, path } = await run(['/opt/cauldron/bin/sh', '-c', LOOKUP, search ? 'lookup' : 'explicit', ...paths], true);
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
    if (!installer) throw new Error('Command not found.');
    const managed = preset && managedPackage(preset, settings);
    const hasNpm = managed && await lookup('npm');
    check();
    let installed: string | undefined;
    if (managed && !hasNpm) {
      const path = await installPackage(clients, container, managed, onProgress, check);
      installed = await lookup([path]);
    } else {
      onProgress(`Installing ${kind.name}`);
      const { code } = await run(installer, false, npm?.env);
      if (code !== 0) throw new Error(`Installation failed (exit code ${code}).`);
      installed = await lookup();
    }
    if (!installed) throw new Error('Command not found after installation.');
    return installed;
  };
  // A second window checks again after the first has finished.
  return installer ? installInTurn(`install ${program} in ${container}`, signal, onProgress, prepare) : prepare();
}
