// The package.json of the VS Code extension. build.ts writes it.

import { LANGUAGES, WITHOUT } from './src/languages.ts';

const known = LANGUAGES.flatMap(({ id, also = [] }) => [id, ...also]);
/** Nothing answers F12, or not yet. */
const when = `!editorHasDefinitionProvider && !isInEmbeddedEditor && editorLangId =~ /^(${[...known, ...Object.keys(WITHOUT)].map((id) => id.replace('.', '\\.')).join('|')})$/`;

export const manifest = {
  name: 'languages',
  publisher: 'cauldron',
  displayName: 'Languages in Containers',
  description: 'Completion, definitions and errors for Python and Go, with the packages of the container that runs the code.',
  version: '0.0.1',
  engines: { vscode: '^1.151.0' },
  browser: './extension.js',
  extensionDependencies: ['cauldron.container-tools'],
  activationEvents: [...known.map((id) => `onLanguage:${id}`), 'onCommand:cauldron.languages.goToDefinition'],
  capabilities: { virtualWorkspaces: true, untrustedWorkspaces: { supported: true } },
  contributes: {
    commands: [
      { command: 'cauldron.languages.restart', category: 'Languages', title: 'Restart the Language Servers' },
      { command: 'cauldron.languages.showLog', category: 'Languages', title: 'Show the Log' },
      { command: 'cauldron.languages.goToDefinition', title: 'Go to Definition' },
    ],
    keybindings: [{ command: 'cauldron.languages.goToDefinition', key: 'f12', when: `editorTextFocus && ${when}` }],
    menus: {
      commandPalette: [{ command: 'cauldron.languages.goToDefinition', when: 'false' }],
      'editor/context': [{ command: 'cauldron.languages.goToDefinition', group: 'navigation@1.1', when }],
    },
    configuration: {
      title: 'Languages in Containers',
      properties: {
        'cauldron.languages.checkTypes': { type: 'boolean', default: false, description: 'Also underline types in Python that do not fit. Otherwise it is only what is surely wrong: the syntax, unknown names, and modules that are not installed.' },
      },
    },
  },
};
