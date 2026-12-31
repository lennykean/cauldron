// The package.json of the VS Code extension. build.ts writes it.
//
// It is code, because the texts about connection problems are the same as in the panel, and because
// every action is described in one place: its name, its icon, and where it appears.

import { problems } from '@cauldron/shared';

/** Marks an item in a view as something with this word in its `contextValue`. */
const is = (word: string) => `viewItem =~ /\\b${word}\\b/`;

interface Action {
  title: string;
  /** In the command palette. The default is Containers. Null omits the category prefix. */
  category?: string | null;
  icon?: string;
  /** Next to the title of a view. */
  titleOf?: string;
  /** When it is there, if that is another question than whether it can be done. */
  titleWhen?: string;
  /** The order there. Without it, they are in the order of their titles. */
  titleOrder?: number;
  /** For which items it is offered. */
  item?: string;
  /** Also as a button on the item, in this order. */
  button?: number;
  /** The section of the context menu. */
  group?: '1_state' | '2_look' | '3_remove';
  /** For Compose files: in the explorer's menu, and with `isRun` also as the button that runs the file in front. */
  onComposeFile?: true;
  isRun?: true;
  /** In the explorer's menu, for the files where this is true. */
  onFiles?: string;
  /** A button at a change that an agent suggests. */
  onSuggestion?: true;
  /** Without an item, it asks which one. Some actions make no sense like that. */
  onlyOnItems?: boolean;
  /** When it is offered. The default is while there is a connection. */
  when?: string;
  enablement?: string;
}

const connected = 'cauldron.connected';
const problem = 'cauldron.problem';
/** Compose is a part of our engine. */
const hasProjects = `${connected} && !cauldron.usesProxy`;

/** See `HOME_SCHEME` in src/folders.ts. */
const isOwnFile = 'resourceScheme == cauldron-home';

/** An agent points at something. */
const hasMarks = 'cauldron.hasMarks';

const actions: Record<string, Action> = {
  // For work on these tools with a real Docker.
  'cauldron.resizeDisk': { title: 'Resize Disk…', category: 'Cauldron' },
  'cauldron.enterAddress': { title: 'Enter Proxy Address…', when: 'cauldron.usesProxy' },
  'cauldron.useEngine': { title: 'Work Without Docker', when: 'cauldron.usesProxy' },

  'cauldron.agents.accept': { title: 'Accept This Change', category: 'Agents', icon: 'check', onSuggestion: true, when: 'cauldron.hasSuggestion' },
  'cauldron.agents.reject': { title: 'Reject This Change', category: 'Agents', icon: 'close', onSuggestion: true, when: 'cauldron.hasSuggestion' },

  'cauldron.marks.previous': { title: 'Previous Mark', category: 'Agents', icon: 'arrow-up', titleOrder: 1, titleOf: 'cauldron.marks', when: hasMarks },
  'cauldron.marks.next': { title: 'Next Mark', category: 'Agents', icon: 'arrow-down', titleOrder: 2, titleOf: 'cauldron.marks', when: hasMarks },
  'cauldron.marks.clearAll': { title: 'Clear All Marks', category: 'Agents', icon: 'clear-all', titleOrder: 3, titleOf: 'cauldron.marks', when: hasMarks },
  'cauldron.marks.clear': { title: 'Clear', category: 'Agents', icon: 'close', item: is('(agentMark|agentAnswer)'), button: 1, group: '3_remove', onlyOnItems: true },
  'cauldron.marks.clearAgent': { title: 'Clear Session Marks', category: 'Agents', item: is('agentAnswer'), group: '3_remove', onlyOnItems: true },

  'cauldron.showContainers': { title: 'Show All Containers', icon: 'dashboard', titleOf: 'cauldron.containers', titleOrder: 3 },
  'cauldron.showNetwork': { title: 'Show Container Network', icon: 'type-hierarchy', titleOf: 'cauldron.containers', titleOrder: 4 },
  'cauldron.openEnvironment': { title: 'Open…', icon: 'arrow-right', item: is('container'), group: '1_state' },
  // The titles have the words that people know from elsewhere: disk, clean up, prune.
  'cauldron.showSpace': { title: 'Show Disk Space', when: hasProjects },
  'cauldron.cleanUp': { title: 'Clean Up Disk Space (docker system prune)', when: hasProjects },
  'cauldron.showSpaceOfImages': { title: 'Show Image Sizes', icon: 'database', titleOf: 'cauldron.images', when: hasProjects, onlyOnItems: true },
  'cauldron.showSpaceOfVolumes': { title: 'Show Volume Sizes', icon: 'database', titleOf: 'cauldron.volumes', when: hasProjects, onlyOnItems: true },
  'cauldron.showAccess': { title: 'Environment access', when: hasProjects },
  'cauldron.showLogins': { title: 'Logins and Secrets', when: hasProjects },
  'cauldron.showSettings': { title: 'Cauldron Settings', category: null, when: '!cauldron.usesProxy' },
  'cauldron.suspend': { title: 'Suspend', category: null, when: 'cauldron.canSuspend' },
  'cauldron.protectLogins': { title: 'Protect Logins…', when: hasProjects },
  'cauldron.addSshKey': { title: 'Add SSH Key…', when: hasProjects },
  'cauldron.newProject': { title: 'Create Environment…', icon: 'add', titleOf: 'cauldron.containers', titleOrder: 1, when: hasProjects },
  'cauldron.showDetails': { title: 'Show Details', icon: 'info', item: is('(container|image|volume|network)'), group: '2_look', onlyOnItems: true },

  // Only the window of Cauldron itself has them. From any other, they open there.
  'cauldron.openOwnFiles': { title: 'Open Cauldron Files', category: 'Files', when: hasProjects },
  'cauldron.openPlace': { title: 'Open Volume or Container…', category: 'Files', icon: 'folder-opened', titleOf: 'workbench.explorer.fileView', titleOrder: 25, titleWhen: 'cauldron.isOwnWindow', when: hasProjects },
  'cauldron.openItemFiles': { title: 'Open Files', icon: 'folder-opened', item: is('(container|volume)'), button: 4, group: '2_look', onlyOnItems: true, when: hasProjects },
  'cauldron.whoCanSee': { title: 'File Access…', category: 'Files', onFiles: isOwnFile, onlyOnItems: true },
  'cauldron.copyMountOption': { title: 'Copy -v Option', category: 'Files', onFiles: isOwnFile, onlyOnItems: true },
  'cauldron.showInSpace': { title: 'Show in Space', category: 'Files', onFiles: 'cauldron.isOwnWindow && explorerResourceIsRoot && resourceScheme =~ /^(container|volume)$/', onlyOnItems: true },

  'cauldron.run': { title: 'Run Container…', icon: 'play', titleOf: 'cauldron.containers', titleOrder: 2 },
  'cauldron.start': { title: 'Start', icon: 'play', item: is('stopped'), button: 3, group: '1_state' },
  'cauldron.stop': { title: 'Stop', icon: 'debug-stop', item: is('running'), button: 3, group: '1_state' },
  'cauldron.restart': { title: 'Restart', icon: 'debug-restart', item: is('running'), group: '1_state' },
  'cauldron.runAnother': { title: 'Duplicate…', icon: 'add', item: is('container'), group: '1_state' },
  'cauldron.openTerminal': { title: 'Open Terminal', icon: 'terminal', item: is('running'), button: 1, group: '2_look' },
  'cauldron.showLogs': { title: 'Show Logs', icon: 'output', item: is('container'), button: 2, group: '2_look' },
  'cauldron.openFolder': { title: 'Open Folder…', icon: 'folder-opened' },
  'cauldron.openPort': { title: 'Open Port', icon: 'open-preview', item: is('ports'), group: '2_look' },
  'cauldron.removeContainer': { title: 'Remove Container…', icon: 'trash', item: is('container'), group: '3_remove' },

  'cauldron.startProject': { title: 'Start Project', icon: 'play', onComposeFile: true, isRun: true, when: hasProjects },
  'cauldron.stopProject': { title: 'Stop Project', icon: 'debug-stop', onComposeFile: true, when: hasProjects },
  'cauldron.restartProject': { title: 'Restart Project', icon: 'debug-restart', onComposeFile: true, when: hasProjects },
  'cauldron.removeProject': { title: 'Remove Project…', icon: 'trash', onComposeFile: true, when: hasProjects },

  'cauldron.pull': { title: 'Pull Image…', icon: 'cloud-download', titleOf: 'cauldron.images' },
  'cauldron.createFromImage': { title: 'Create Environment…', icon: 'add', item: `${is('builtIn')} && ${hasProjects}`, enablement: hasProjects, button: 1, group: '1_state', onlyOnItems: true },
  'cauldron.runThis': { title: 'Run', icon: 'play', item: is('image'), button: 2, group: '1_state', onlyOnItems: true },
  'cauldron.removeImage': { title: 'Remove Image…', icon: 'trash', item: is('removable'), group: '3_remove' },
  'cauldron.removeVolume': { title: 'Remove Volume…', icon: 'trash', item: is('volume'), group: '3_remove' },
  'cauldron.removeNetwork': { title: 'Remove Network…', icon: 'trash', item: is('network'), group: '3_remove' },

  // See src/bridge.ts. `cauldron.bridge` is a `Stage`, and missing while there is no bridge, as with a real Docker.
  'cauldron.showBridge': { title: 'Show cauldron-bridge', icon: 'plug', titleOf: 'cauldron.networks', when: 'cauldron.bridge' },
  'cauldron.turnOnBridge': { title: 'Turn On cauldron-bridge…', when: 'cauldron.bridge == off' },
  // See src/room.ts.
  'cauldron.saveEverything': { title: 'Backup and restore…', category: 'Cauldron' },
  'cauldron.turnOffBridge': { title: 'Turn Off cauldron-bridge', when: 'cauldron.bridge && cauldron.bridge != off' },
};

const entries = Object.entries(actions);
/** Files that the engine can reach. */
const isComposeFile = `resourceLangId == dockercompose && resourceScheme =~ /^(container|volume|file)$/ && ${hasProjects}`;

// The Containers view stays visible during connection problems. A command on its own line becomes a button.
const views = [
  { id: 'cauldron.containers', name: 'Containers', remove: 'cauldron.removeContainer' },
  { id: 'cauldron.images', name: 'Images', remove: 'cauldron.removeImage', empty: 'No cached images\n[Pull Image](command:cauldron.pull)', when: `!${problem}` },
  { id: 'cauldron.volumes', name: 'Volumes', remove: 'cauldron.removeVolume', empty: 'No volumes created', when: `!${problem}`, visibility: 'collapsed' },
  { id: 'cauldron.networks', name: 'Networks', remove: 'cauldron.removeNetwork', empty: 'No networks created', when: `!${problem}`, visibility: 'collapsed' },
];
const runContainer = '[Run Container from Image](command:cauldron.run)';

export const manifest = {
  name: 'container-tools',
  displayName: 'Container Tools',
  description: 'Containers, images, volumes and networks.',
  publisher: 'cauldron',
  version: '0.0.1',
  license: 'MIT',
  engines: { vscode: '^1.150.0' },
  browser: './extension.js',
  activationEvents: ['onStartupFinished', 'onFileSystem:container', 'onFileSystem:volume', 'onFileSystem:file', 'onFileSystem:cauldron-home'],
  enabledApiProposals: ['ipc', 'fsChunks', 'treeViewActiveItem', 'fileSearchProvider2', 'textSearchProvider2'],
  contributes: {
    viewsContainers: {
      activitybar: [{ id: 'cauldron', title: 'Containers', icon: 'cauldron.svg' }],
      // Next to the terminal.
      panel: [{ id: 'cauldron-timeline', title: 'Rewind', icon: '$(history)' }, { id: 'cauldron-marks', title: 'Marks', icon: '$(location)' }],
    },
    views: {
      cauldron: views.map(({ id, name, when, visibility }) => ({ id, name, when, visibility })),
      'cauldron-timeline': [{ id: 'cauldron.timeline', name: 'Rewind', type: 'webview', when: 'cauldron.canRewind' }],
      'cauldron-marks': [{ id: 'cauldron.marks', name: 'Marks', when: hasMarks }],
    },
    viewsWelcome: [
      { view: 'cauldron.containers', when: hasProjects, contents: `[Create Environment](command:cauldron.newProject)\n${runContainer}` },
      { view: 'cauldron.containers', when: `${connected} && cauldron.usesProxy`, contents: runContainer },
      ...views.flatMap(({ id, empty }) => empty ? [{ view: id, contents: empty, when: connected }] : []),
      ...Object.entries(problems).map(([name, { title, text, needsAddress }]) => ({
        view: 'cauldron.containers',
        when: `${problem} == ${name}`,
        contents: [`${title}.`, text, ...(needsAddress ? ['[Enter Address](command:cauldron.enterAddress)', '[Work Without Docker](command:cauldron.useEngine)'] : [])].filter(Boolean).join('\n'),
      })),
      // On lines of their own, links are buttons.
      { view: 'explorer', when: 'cauldron.isOff', contents: 'Stopped.\n[Start](command:cauldron.startPlace)' },
      { view: 'explorer', when: `workspaceFolderCount == 0 && ${connected} && !cauldron.isOff`, contents: '[Open Volume or Container](command:cauldron.openPlace)' },
    ],
    commands: entries.map(([command, { title, icon, enablement, category = 'Containers' }]) => ({
      command,
      title,
      ...(category !== null && { category }),
      ...(enablement && { enablement }),
      icon: icon && `$(${icon})`,
    })),
    menus: {
      commandPalette: entries.map(([command, { onlyOnItems, when = connected }]) => ({ command, when: onlyOnItems ? 'false' : when })),
      'view/title': [
        ...entries.flatMap(([command, { titleOf, titleOrder, titleWhen, when = connected }]) => (titleOf ? [{ command, when: `view == ${titleOf} && ${titleWhen ?? when}`, group: titleOrder ? `navigation@${titleOrder}` : 'navigation' }] : [])),
        { command: 'cauldron.saveEverything', when: `view == cauldron.containers && ${hasProjects}`, group: 'backup' },
      ],
      'view/item/context': entries.flatMap(([command, { item, button, group }]) => [
        ...(item && button ? [{ command, when: item, group: `inline@${button}` }] : []),
        ...(item && group ? [{ command, when: item, group }] : []),
      ]),
      'explorer/context': [
        ...entries.filter(([, { onComposeFile }]) => onComposeFile).map(([command], i) => ({ command, when: isComposeFile, group: `0_project@${i}` })),
        ...entries.flatMap(([command, { onFiles }], i) => (onFiles ? [{ command, when: onFiles, group: `1_files@${i}` }] : [])),
      ],
      'editor/title': entries.filter(([, { onSuggestion }]) => onSuggestion).map(([command, { when }], i) => ({ command, when, group: `navigation@${i}` })),
      'editor/title/run': entries.filter(([, { isRun }]) => isRun).map(([command]) => ({ command, when: isComposeFile })),
    },
    keybindings: [
      // VS Code on macOS assigns Enter to rename instead of opening the selected terminal.
      { command: 'list.select', key: 'enter', when: 'isMac && terminalTabsFocus && listFocus && !inputFocus' },
      { command: 'workbench.action.terminal.renameActiveTab', key: 'f2', when: 'isMac && terminalTabsFocus && listFocus && !inputFocus && terminalTabsSingularSelection' },
      ...Object.entries({ next: '.', previous: ',' }).flatMap(([way, key]) =>
        [true, false].map((isInEditor) => ({
          command: `cauldron.marks.${way}`,
          key: `ctrl+alt+${key}`,
          mac: `ctrl+cmd+${key}`,
          when: `${hasMarks} && ${isInEditor ? '' : '!'}editorTextFocus`,
          args: { isInEditor },
        })),
      ),
      ...views.map(({ id, remove }) => ({ command: remove, key: 'delete', mac: 'cmd+backspace', when: `focusedView == ${id} && listFocus && !inputFocus` })),
    ],
    // To VS Code, a key that is not complete is a text, and it makes no suggestions in texts.
    configurationDefaults: { '[dockercompose]': { 'editor.quickSuggestions': { other: 'on', comments: 'off', strings: 'on' } } },
    resourceLabelFormatters: [
      ...['container', 'volume'].map((scheme) => ({ scheme, formatting: { label: '${path}', separator: '/', workspaceSuffix: scheme } })),
      // As people write it in a terminal.
      { scheme: 'cauldron-home', formatting: { label: '${path}', separator: '/', tildify: true } },
    ],
  },
};
