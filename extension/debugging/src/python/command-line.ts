// What a configuration in launch.json means for `python`.

export interface PythonConfig {
  /** How to start Python, if it is not the one of the project. `pythonPath` is an old name for it. */
  python?: string | string[];
  pythonArgs?: string[];
  /** One of these three. */
  program?: string;
  module?: string;
  code?: string | string[];
  /** Text is for a shell. */
  args?: string | string[];
}

export function commandLine({ python = 'python3', pythonArgs = [], program, module, code, args = [] }: PythonConfig): string[] {
  const target = module ? ['-m', module] : code ? ['-c', [code].flat().join('\n')] : program ? [program] : undefined;
  if (!target) throw new Error('This configuration does not say what to run: "program", "module" or "code".');
  const command = [...[python].flat(), ...pythonArgs, ...target];
  return typeof args === 'string' ? ['sh', '-c', `exec "$0" "$@" ${args}`, ...command] : [...command, ...args.map(String)];
}
