// The languages that have a server here. To add one: ../servers.ts gets the program, and this says how to use it.

export interface Language {
  /** `python`, as VS Code calls it. */
  id: string;
  name: string;
  /** Other kinds of files that the server knows. */
  also?: string[];
  /** What serves it, by the name of its file in the extension. */
  program: string;
  args: string[];
  /** For `sh`, before it starts: variables, for example. */
  before?: string;
  /** For `sh`, in the folder of the code: fails if this container cannot run the language, and prints its version. */
  look: string;
  /** Files in the folder where a program or package begins. The first kind goes before the others. */
  marks: string[][];
  /** A folder with packages that only this container can use. */
  packages?: string;
  /** What the server gets at the start and when it asks. `isStrict`: somebody wants more than what is surely wrong. */
  settings(isStrict: boolean): object;
  /** In settings, the server asks for this section. */
  section: string;
  /** How the server names imports of modules that are not there. */
  missing?: RegExp;
}

const python: Language = {
  id: 'python',
  name: 'Python',
  program: 'ty',
  args: ['server'],
  look: 'for python in .venv/bin/python venv/bin/python python3 python; do command -v $python > /dev/null && exec $python -V; done; exit 1',
  marks: [['pyproject.toml', 'ty.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'manage.py']],
  packages: '.venv',
  section: 'ty',
  // Most code has types in some places only, and works. With all of its rules, ty finds 150 mistakes in Flask.
  // Names of arguments in the middle of the code are not everybody's taste, and Python's own extension has them off.
  settings: (isStrict) => ({ inlayHints: { variableTypes: false, callArgumentNames: false }, ...(!isStrict && { configuration: { rules: { all: 'ignore', 'unresolved-reference': 'warn', 'unresolved-import': 'warn' } } }) }),
  missing: /^(import-not-found|unresolved-import)$/,
};

const go: Language = {
  id: 'go',
  name: 'Go',
  also: ['go.mod', 'go.work'],
  program: 'gopls',
  args: ['serve'],
  // It would start a second process that counts how people use it, and both together need 1.3 GB. Its settings have no
  // switch for that, only a file. Those of `go` itself stay where they are. More garbage collection saves 200 MB.
  before: `GOENV="$(go env GOENV)" && export GOENV GOGC=50 XDG_CONFIG_HOME=/tmp/cauldron-gopls-settings
mkdir -p $XDG_CONFIG_HOME/go/telemetry && echo off > $XDG_CONFIG_HOME/go/telemetry/mode`,
  look: 'command -v go > /dev/null && go env GOVERSION',
  marks: [['go.work'], ['go.mod']],
  section: 'gopls',
  settings: () => ({}),
};

export const LANGUAGES: readonly Language[] = [python, go];

export const languageOf = (id: string): Language | undefined => LANGUAGES.find((one) => one.id === id || one.also?.includes(id));

/** Languages that people write programs in, and for which there is nothing here yet. The rest is text, or VS Code knows it. */
export const WITHOUT: Readonly<Record<string, string>> = {
  c: 'C', clojure: 'Clojure', cpp: 'C++', csharp: 'C#', dart: 'Dart', elixir: 'Elixir', erlang: 'Erlang', fsharp: 'F#', haskell: 'Haskell', java: 'Java',
  julia: 'Julia', kotlin: 'Kotlin', lua: 'Lua', 'objective-c': 'Objective-C', perl: 'Perl', php: 'PHP', r: 'R', ruby: 'Ruby', rust: 'Rust', scala: 'Scala',
  swift: 'Swift', vb: 'Visual Basic', zig: 'Zig',
};
