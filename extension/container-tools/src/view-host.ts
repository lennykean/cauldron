// Shows views in webviews, and passes messages between them, the engine and the editor.
//
// A webview is a sandboxed page without access to anything. A view in it learns what to show, and gets
// a channel to the engine. The views are in desktop/, and desktop/src/protocol.ts has the messages.

import * as vscode from 'vscode';
import { messageOf } from '@cauldron/shared';
import { serveMessages, type Channel, type Connection } from '@cauldron/api-client';
import type { Action, FromView, Shown, ToView, ViewName } from '../../../desktop/src/protocol.ts';
import { showError } from './messages.ts';
import { previewTasks, type PreviewContext } from './preview-tasks.ts';
import { randomText } from './random.ts';

/** Closing and task offers belong to one tab. */
export type EditorAction = Exclude<Action, { action: 'close' | 'task' }>;

interface Kind {
  /** Until the view sets its own. */
  title: string;
  icon: string | { light: string; dark: string };
  /** Whether the page goes on while another tab covers it. Otherwise it ends, and starts again later. */
  goesOn: boolean;
}

const kinds: Record<ViewName, Kind> = {
  containers: { title: 'Containers', icon: 'dashboard', goesOn: true },
  map: { title: 'Live Network', icon: 'type-hierarchy', goesOn: true },
  container: { title: 'Container', icon: 'package', goesOn: true },
  project: { title: 'Environment', icon: 'dashboard', goesOn: true },
  logs: { title: 'Logs', icon: 'output', goesOn: true },
  access: { title: 'Access', icon: 'shield', goesOn: false },
  logins: { title: 'Logins and Secrets', icon: 'key', goesOn: true },
  image: { title: 'Image', icon: 'layers', goesOn: false },
  // A download must not stop, and nobody wants to fill in a form twice.
  pull: { title: 'Pull Image', icon: 'cloud-download', goesOn: true },
  run: { title: 'Run a Container', icon: 'play', goesOn: true },
  change: { title: 'Change a Container', icon: 'settings-gear', goesOn: true },
  volume: { title: 'Volume', icon: 'database', goesOn: false },
  network: { title: 'Network', icon: 'globe', goesOn: false },
  // What somebody has ticked should not be gone when they come back.
  space: { title: 'Space', icon: 'database', goesOn: true },
  // VS Code already has a view with the name Timeline. Whoever goes back looks at the terminal first,
  // and then perhaps wants to undo it.
  timeline: { title: 'Rewind', icon: 'history', goesOn: true },
  preview: { title: 'Preview', icon: 'open-preview', goesOn: true },
  bridge: { title: 'cauldron-bridge', icon: 'plug', goesOn: false },
  settings: { title: 'Cauldron Settings', icon: { light: 'cauldron-light.svg', dark: 'cauldron-dark.svg' }, goesOn: true },
};

/** Where a view is: a tab, or a place in the side bar or the panel. */
interface Place {
  setTitle(title: string): void;
  close(): void;
}

/** What a page needs from its host. */
interface Around extends Place {
  preview?: PreviewContext;
  canStartInTerminal: boolean;
  /** See `ToView`. */
  home: string | null | undefined;
  /** See `ToView`. */
  environment(): string | undefined;
  /** See `ToView`. Has a secret, so only one view gets it. */
  bridgeCommand(): string | undefined;
  act(action: EditorAction): void;
  state(): unknown;
  remember(state: unknown): void;
}

/** Kept in the browser for each open view, for the time after a reload. */
interface Memory {
  title?: string;
  state?: unknown;
}

export class ViewHost implements vscode.Disposable {
  readonly #canStartInTerminal: boolean;
  readonly #folder: vscode.Uri;
  readonly #connection: Connection;
  readonly #act: (action: EditorAction) => void;
  readonly #storage: vscode.Memento;
  readonly #home: string | null | undefined;
  readonly #memory: Record<string, Memory>;
  readonly #tabs = new Map<string, { panel: vscode.WebviewPanel; page: Page }>();
  readonly #registrations: vscode.Disposable[];
  /** What starts cauldron-bridge. See `ToView`. */
  bridgeCommand: () => string | undefined = () => undefined;
  /** What this window works in. See `ToView`. */
  environment?: string;
  preview?: PreviewContext;

  get #options(): vscode.WebviewOptions {
    return { enableScripts: true, localResourceRoots: [this.#folder] };
  }

  /** `folder` has the built views: views.js and views.css. For `home`, see `ToView`. */
  constructor(folder: vscode.Uri, connection: Connection, storage: vscode.Memento, home: string | null | undefined, act: (action: EditorAction) => void, canStartInTerminal = false) {
    this.#canStartInTerminal = canStartInTerminal;
    this.#folder = folder;
    this.#home = home;
    this.#connection = connection;
    this.#act = act;
    this.#storage = storage;
    this.#memory = { ...storage.get<Record<string, Memory>>('views') };
    this.#registrations = [
      ...(Object.keys(kinds) as ViewName[]).map((view) =>
        vscode.window.registerWebviewPanelSerializer(typeOf(view), {
          // What the script below has stored, if its page has ever begun.
          deserializeWebviewPanel: async (panel, stored: Shown | undefined) => {
            const shown = stored ?? this.#whatWasIn(view, panel.title);
            if (shown && !this.#tabs.has(keyOf(shown))) void this.#fill(panel, shown);
            else panel.dispose();
          },
        }),
      ),
      vscode.window.onDidChangeWindowState(({ focused }) => {
        if (!focused) return;
        const settingsTab = this.#tabs.get('settings');
        if (settingsTab?.panel.visible) settingsTab.page.show({ view: 'settings', params: {} });
      }),
    ];
  }

  dispose(): void {
    for (const registration of this.#registrations) registration.dispose();
    for (const { panel } of [...this.#tabs.values()]) panel.dispose();
  }

  /**
   * Goes to the tab with this view, or opens one, with `beside` in the group to the right. With `keepsFocus`,
   * somebody goes on typing where they are.
   */
  async open(shown: Shown, { beside = false, keepsFocus: preserveFocus = false } = {}): Promise<void> {
    const open = this.#tabs.get(keyOf(shown));
    if (open) {
      open.page.show(shown);
      open.panel.reveal(undefined, preserveFocus);
      return;
    }
    const { goesOn } = kinds[shown.view];
    const asleep = this.#findAsleep(shown);
    const viewColumn = asleep?.group.viewColumn ?? (beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
    const panel = vscode.window.createWebviewPanel(typeOf(shown.view), titleOf(shown), { viewColumn, preserveFocus }, { retainContextWhenHidden: goesOn, ...this.#options });
    // VS Code stores it a moment later. Until then, extensions that start again would not know what is in the tab.
    await this.#fill(panel, shown);
    if (asleep) await vscode.window.tabGroups.close(asleep);
  }

  /** Gives a view that is open everything that it needs once more. See `ToView`. */
  refresh(shown: Shown): void {
    this.#tabs.get(keyOf(shown))?.page.show(shown);
  }

  /** Shows a view in the side bar or the panel, where the extension's package.json has a place for it. */
  register(id: string, shown: Shown): vscode.Disposable {
    const { goesOn } = kinds[shown.view];
    const provider: vscode.WebviewViewProvider = {
      resolveWebviewView: (view) => {
        // It belongs to the window, so only the user can close it.
        const page = this.#start(view.webview, shown, { setTitle: (title) => void (view.title = title), close: () => {} });
        view.onDidChangeVisibility(() => view.visible || goesOn || page.stop());
        view.onDidDispose(() => page.stop());
      },
    };
    return vscode.window.registerWebviewViewProvider(id, provider, { webviewOptions: { retainContextWhenHidden: goesOn } });
  }

  /** Ends when VS Code has stored what is in the tab. */
  #fill(panel: vscode.WebviewPanel, shown: Shown): Thenable<void> {
    const { icon, goesOn } = kinds[shown.view];
    const key = keyOf(shown);
    const page = this.#start(panel.webview, shown, { setTitle: (title) => void (panel.title = title), close: () => panel.dispose() });
    panel.iconPath = typeof icon === 'string'
      ? new vscode.ThemeIcon(icon)
      : {
          light: vscode.Uri.joinPath(this.#folder, '..', icon.light),
          dark: vscode.Uri.joinPath(this.#folder, '..', icon.dark),
        };
    panel.onDidChangeViewState(() => {
      if (!panel.visible && !goesOn) page.stop();
      else if (panel.active && shown.view === 'settings') page.show(shown);
    });
    panel.onDidDispose(() => {
      page.stop();
      this.#tabs.delete(key);
      void this.#remember(key, undefined);
    });
    this.#tabs.set(key, { panel, page });
    return this.#remember(key, { title: panel.title });
  }

  /** The extensions can start again right after a tab has opened, for example with another container. */
  #whatWasIn(view: ViewName, title: string): Shown | undefined {
    const key = Object.keys(this.#memory).find((key) => key.split(' ', 1)[0] === view && !this.#tabs.has(key) && this.#memory[key]!.title === title);
    return key === undefined ? undefined : ({ view, params: JSON.parse(key.slice(view.length) || '{}') } as Shown);
  }

  #start(webview: vscode.Webview, shown: Shown, place: Place): Page {
    const key = keyOf(shown);
    const title = this.#memory[key]?.title;
    if (title) place.setTitle(title);
    // Setting them loads the page once more, even when it is empty.
    if (!webview.options.enableScripts) webview.options = this.#options;
    const page = new Page(webview, this.#connection, shown, {
      ...place,
      preview: this.preview,
      canStartInTerminal: this.#canStartInTerminal,
      home: this.#home,
      environment: () => this.environment,
      bridgeCommand: () => this.bridgeCommand(),
      act: this.#act,
      state: () => this.#memory[key]?.state,
      remember: (state) => void this.#remember(key, { state }),
      setTitle: (title) => {
        place.setTitle(title);
        void this.#remember(key, { title });
      },
    });
    webview.html = textOf(webview, this.#folder, shown, this.#home);
    return page;
  }

  #remember(key: string, memory: Memory | undefined): Thenable<void> {
    if (memory) this.#memory[key] = { ...this.#memory[key], ...memory };
    else delete this.#memory[key];
    return this.#storage.update('views', this.#memory);
  }

  /**
   * After a reload, VS Code only starts the pages of tabs that somebody can see. It has no way to go to one
   * of the others, and does not say what is in them. So this looks for the title.
   */
  #findAsleep(shown: Shown): vscode.Tab | undefined {
    const title = this.#memory[keyOf(shown)]?.title ?? titleOf(shown);
    const isAwake = [...this.#tabs.values()].some(({ panel }) => panel.viewType === typeOf(shown.view) && panel.title === title);
    if (isAwake) return undefined;
    return vscode.window.tabGroups.all
      .flatMap(({ tabs }) => tabs)
      // VS Code puts a word of its own in front of the type.
      .find(({ input, label }) => input instanceof vscode.TabInputWebview && input.viewType.endsWith(typeOf(shown.view)) && label === title);
  }
}

/** The page in one webview. VS Code can start it more than once. */
class Page {
  readonly #webview: vscode.Webview;
  readonly #connection: Connection;
  readonly #around: Around;
  #shown: Shown;
  readonly #tasks?: ReturnType<typeof previewTasks>;
  #channel: Channel | undefined;

  constructor(webview: vscode.Webview, connection: Connection, shown: Shown, around: Around) {
    this.#webview = webview;
    this.#connection = connection;
    this.#shown = shown;
    this.#around = around;
    if (around.preview && shown.view === 'preview' && (!shown.params.project || shown.params.project === around.environment())) {
      this.#tasks = previewTasks(around.preview);
    }
    webview.onDidReceiveMessage((message: FromPage) => this.#receive(message));
  }

  show(shown: Shown): void {
    this.#shown = shown;
    const { home } = this.#around;
    const environment = this.#around.environment();
    this.#post({
      type: 'show', ...shown, state: this.#around.state(), home, environment,
      ...(shown.view === 'bridge' && { bridgeCommand: this.#around.bridgeCommand() }),
      ...(shown.view === 'containers' && environment === undefined && this.#around.canStartInTerminal && { canOpenTerminal: true }),
      canStartInTerminal: shown.view === 'run' && this.#around.canStartInTerminal,
    });
  }

  /** Ends all requests of the page. */
  stop(): void {
    const channel = this.#channel;
    this.#channel = undefined;
    channel?.onClose();
  }

  #receive(message: FromPage): void {
    switch (message.type) {
      case 'started':
        this.stop();
        this.#channel = this.#connect();
        break;
      case 'ready':
        this.show(this.#shown);
        break;
      case 'engine':
        this.#channel?.onMessage(message.message);
        break;
      case 'remember':
        this.#around.remember(message.state);
        break;
      case 'title':
        this.#around.setTitle(message.title);
        break;
      case 'ask': {
        const { id, question } = message;
        const answer = (value?: unknown) => this.#post({ type: 'answer', id, answer: value });
        if (question === 'previewTasks') {
          if (!this.#tasks) return answer();
          this.#tasks.offer(message.with.container).then(answer, (error) => {
            console.error('Cannot read Preview tasks', error);
            answer();
          });
        } else if (question === 'unsaved') {
          vscode.commands.executeCommand('_cauldron.unsaved', message.with.place, message.with.save).then(answer, () => answer());
        } else if (question === 'browserExtension') {
          vscode.commands.executeCommand('_cauldron.browserExtension', message.with.download === true).then(answer, () => answer());
        } else if (question === 'bridgeInstaller') {
          if (this.#shown.view !== 'bridge' && this.#shown.view !== 'settings') return answer();
          const args = message.with.download === undefined ? [] : [message.with.download];
          vscode.commands.executeCommand('_cauldron.bridgeInstaller', ...args).then(answer, () => answer());
        } else if (question === 'updateHomeDefaults') {
          vscode.commands.executeCommand('_cauldron.updateHomeDefaults', message.with).then(answer, () => answer());
        } else if (question === 'environmentSettings') {
          vscode.commands.executeCommand('_cauldron.readEnvironmentSettings').then(answer, () => answer());
        } else if (question === 'updateEnvironmentSettings') {
          vscode.commands.executeCommand('_cauldron.updateEnvironmentSettings', message.with).then(answer, () => answer());
        } else if (question === 'agentPreferences') {
          vscode.commands.executeCommand('_cauldron.readAgentPreferences').then(answer, () => answer());
        } else if (question === 'updateAgentPreferences') {
          vscode.commands.executeCommand('_cauldron.updateAgentPreferences', message.with).then(answer, () => answer());
        }
        break;
      }
      case 'do': {
        const { type: _, ...action } = message;
        if (action.action === 'close') this.#around.close();
        else if (action.action === 'task' || (action.action === 'terminal' && this.#shown.view === 'preview')) {
          if (!this.#tasks) return showError('Environment unavailable.');
          void this.#tasks.run(action).catch((error) => showError(messageOf(error)));
        } else this.#around.act(action);
        break;
      }
    }
  }

  #connect(): Channel {
    const channel: Channel = {
      send: (message) => {
        // After `stop`, answers can still arrive. The page that asked is gone.
        if (this.#channel !== channel) return;
        // VS Code sends the whole buffer that the data is in, so this makes a small one.
        this.#post({ type: 'engine', message: message.type === 'data' ? { ...message, data: new Uint8Array(message.data) } : message });
      },
      close: () => {},
      onMessage: () => {},
      onClose: () => {},
    };
    serveMessages(channel, this.#connection);
    return channel;
  }

  #post(message: ToView): void {
    void this.#webview.postMessage(message);
  }
}

/** Until the view has loaded and says it. A name that is known should not be another one for a moment. */
const titleOf = (shown: Shown): string => (shown.view === 'project' ? shown.params.project : kinds[shown.view].title);

const typeOf = (view: ViewName) => `cauldron.${view}`;

/** Views with the same key share a tab. Which part of a container somebody wants to see does not matter. */
function keyOf({ view, params }: Shown): string {
  // There is one page about each of these, whatever somebody looks for in it.
  if (view === 'space' || view === 'logins' || view === 'settings') return view;
  const { tab: _, installedPath: _installedPath, ...about } = params as { tab?: unknown; installedPath?: boolean };
  return `${view} ${JSON.stringify(about)}`;
}

/** `started` comes from the script below, each time the page starts. */
type FromPage = FromView | { type: 'started' };

/** Runs before the view. After a reload, VS Code gives a tab back together with what its page has stored. */
const start = () => {
  const api = acquireVsCodeApi();
  api.postMessage({ type: 'started' });
  addEventListener('message', ({ data, source }: MessageEvent<ToView>) => {
    // VS Code passes our messages on in this window. An app in a preview can send some of its own.
    if (source !== window || data.type !== 'show') return;
    // Nobody wants the same question again after a reload.
    const { ask: _, installedPath: _installedPath, ...params } = data.params as { ask?: unknown; installedPath?: boolean };
    api.setState({ view: data.view, params });
  });
  Object.assign(globalThis, { acquireVsCodeApi: () => api });
};
declare function acquireVsCodeApi(): { postMessage(message: FromPage): void; setState(state: { view: ViewName; params: Shown['params'] }): void };

/** All ports, because a preview can lead from one to another. */
const previewSources = (home: string | null | undefined) => (home ? home.replace('//', '//*.') : 'http://localhost:* http://127.0.0.1:*');

function textOf(webview: vscode.Webview, folder: vscode.Uri, shown: Shown, home: string | null | undefined): string {
  const address = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(folder, file)).toString();
  const nonce = randomText();
  const source = webview.cspSource;
  const policy = [
    "default-src 'none'",
    `script-src ${source} 'nonce-${nonce}'`,
    `style-src ${source} 'unsafe-inline'`,
    `img-src ${source} data: blob:`,
    `font-src ${source} data:`,
    ...(shown.view === 'preview' ? [`frame-src ${previewSources(home)}`] : []),
  ].join('; ');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<link rel="stylesheet" href="${address('views.css')}">
</head>
<body data-view="${shown.view}">
<div id="root"></div>
<script nonce="${nonce}">(${start})()</script>
<script src="${address('views.js')}"></script>
</body>
</html>`;
}
