// The package.json of the VS Code extension. build.ts writes it.

import { OWN } from './src/python/types.ts';

const text = (description: string, more: object = {}) => ({ type: 'string', description, ...more });
const yesOrNo = (description: string, value: boolean) => ({ type: 'boolean', description, default: value });
const list = (description: string) => ({ type: 'array', items: { type: 'string' }, description, default: [] });

const pathMappings = {
  type: 'array',
  description: 'Where the files are for the program, if that is another place than in the editor.',
  items: { type: 'object', properties: { localRoot: text('The folder in the editor.'), remoteRoot: text('The same folder for the program.') } },
  default: [],
};

/** What `launch` and `attach` have in common. The names are those of VS Code's extension for Python. */
const both = {
  justMyCode: yesOrNo('Only stop in the code of the project, and not in packages.', true),
  django: yesOrNo('Also stop in templates of Django.', false),
  jinja: yesOrNo('Also stop in templates of Jinja, as in Flask.', false),
  showReturnValue: yesOrNo('Show what a function has returned, after a step over it.', true),
  subProcess: yesOrNo('Also debug the Python programs that the program starts, such as the one that a web server starts again after each change.', true),
  pathMappings,
};

/** Without a label, VS Code takes these for more about a debugger that somebody else has. So ours never gets their sessions. */
const fromFiles = {
  languages: ['python'],
  configurationAttributes: {
    launch: {
      properties: {
        program: text('The file to run.', { default: '${file}' }),
        module: text('The module to run instead of a file, as with `python -m`.'),
        code: { type: ['string', 'array'], description: 'Python code to run instead of a file.' },
        args: { type: ['array', 'string'], items: { type: 'string' }, description: 'What the program gets on its command line. If this is one text, a shell takes it apart.', default: [] },
        python: { type: ['string', 'array'], items: { type: 'string' }, description: 'How to start Python. Otherwise, it is the virtual environment in the project, or the Python of the container.' },
        pythonArgs: list('Options for Python itself.'),
        cwd: text('The folder in which the program runs.', { default: '${workspaceFolder}' }),
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Variables for the program.', default: {} },
        envFile: text('A file with more variables.', { default: '${workspaceFolder}/.env' }),
        console: { enum: ['integratedTerminal', 'internalConsole'], enumDescriptions: ['In a terminal, where you can also type.', 'In the debug console.'], description: 'Where the output goes.', default: 'integratedTerminal' },
        stopOnEntry: yesOrNo('Stop at the first line.', false),
        ...both,
      },
    },
    attach: {
      properties: {
        connect: { type: 'object', description: 'Where `python -m debugpy --listen` waits.', properties: { host: text('Its container, if it is another one.', { default: 'localhost' }), port: { type: 'number', default: 5678 } }, required: ['port'] },
        ...both,
      },
    },
  },
  configurationSnippets: [
    { label: 'Python: This File', body: { name: 'Python: This File', type: 'debugpy', request: 'launch', program: '^"\\${file}"' } },
    { label: 'Python: Module', body: { name: 'Python: ${1:module}', type: 'debugpy', request: 'launch', module: '${1:module}' } },
  ],
};

/**
 * What F5 takes without a launch.json. It has no sessions of its own: src/start/project.ts gives them to the others. For
 * a file in any other language, an installed debugger decides.
 */
const project = { type: 'cauldron', label: 'This Project', languages: ['javascript', 'typescript', 'javascriptreact', 'typescriptreact', 'python'] };

/** VS Code's own key waits until no session is open: see src/start/key.ts. */
const startKey = { command: 'workbench.action.debug.start', key: 'f5', when: "debuggersAvailable && (debugState == 'running' && cauldron.debugging.onlyConnected || debugState != 'stopped' && cauldron.debugging.connecting)" };

export const manifest = {
  name: 'debugging',
  publisher: 'cauldron',
  version: '0.0.0',
  displayName: 'Debugging',
  description: 'Runs and debugs programs in the container that is open',
  engines: { vscode: '^1.151.0' },
  browser: './extension.js',
  extensionDependencies: ['cauldron.container-tools'],
  // It waits for clicks next to line numbers.
  activationEvents: ['onStartupFinished', 'onDebug', 'onDebugResolve:cauldron', 'onDebugInitialConfigurations'],
  capabilities: { virtualWorkspaces: true, untrustedWorkspaces: { supported: true } },
  contributes: {
    breakpoints: ['python', 'django-html', 'django-txt', 'jinja', 'jinja-html'].map((language) => ({ language })),
    // `python` is the old name for the same.
    commands: [{ command: 'cauldron.debugging.choose', title: 'Choose What to Run…', category: 'Debug' }],
    keybindings: [startKey],
    debuggers: [
      project,
      { ...fromFiles, type: 'debugpy' },
      { ...fromFiles, type: 'python', languages: [], deprecated: 'Use the type "debugpy".', hiddenWhen: 'true' },
      { type: OWN, label: 'Python', languages: [], hiddenWhen: 'true' },
    ],
  },
};
