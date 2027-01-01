// Entry point of the built-in Container Tools VS Code extension.
//
// Runs inside VS Code's sandboxed extension host and talks to Docker solely over the
// `MessagePassingProtocol` handed in by the editor page.

import * as vscode from 'vscode';
import { CAULDRON_PATH, CauldronClient, DockerClient, MessageConnection, type Connection } from '@cauldron/api-client';
import { DockerStore, explain, messageOf } from '@cauldron/shared';
import type { Shown } from '../../../desktop/src/protocol.ts';
import type { ContainerTools, Environment } from '../api.ts';
import type { PageFacts } from '../page.ts';
import { OWN, shellOf, useKey } from '../terminals/addresses.ts';
import { enterPlace, findPlace, withLogin, type Clients, type Place, type Surroundings } from '../place.ts';
import { bringHome } from '../terminals/home.ts';
import { isOwnTerminal } from '../terminals/own.ts';
import { perform } from './actions.ts';
import type { EditorAddress } from '../agents/editor-access.ts';
import { followAgents } from './agents/index.ts';
import { checkSight, ProjectContainers } from './agents/containers.ts';
import { MarksInEditor } from './agents/marks.ts';
import { Bridge } from './bridge.ts';
import { vscodeChannel } from './channel.ts';
import { registerCommands } from './commands.ts';
import { ComposeFiles } from './compose.ts';
import { askBefore } from '../../git/src/ask-person.ts';
import { BusyWatch } from './busy.ts';
import { OpenEnvironment } from './environment.ts';
import { EditorFiles } from './editor-files.ts';
import { filesThrough } from './files.ts';
import { fileLinks } from './file-links.ts';
import { closeLostFolders, HOME_SCHEME, workIn } from './folders.ts';
import { PlaceFileSystemProvider } from './fs-provider.ts';
import { showError } from './messages.ts';
import { WAS_DELETED } from './room-words.ts';
import { nameOfPlace, OwnWindow } from './own-window.ts';
import { PortWatch } from './open-ports.ts';
import { endPrograms } from './programs.ts';
import { RoomWatch } from './room.ts';
import { runWhenReady } from './run.ts';
import { PlaceSearch } from './search.ts';
import { Sizes } from './sizes.ts';
import { spaceLinks } from './space-links.ts';
import { ViewHost } from './view-host.ts';
import { ContainersTreeProvider, ImagesTreeProvider, NetworksTreeProvider, VolumesTreeProvider } from './views.ts';

/** What VS Code leaves out when it watches a folder. */
const notWatched = (uri: vscode.Uri): string[] =>
  Object.entries(vscode.workspace.getConfiguration('files', uri).get<Record<string, boolean>>('watcherExclude', {})).flatMap(([pattern, isOut]) => (isOut ? [pattern] : []));

/** Runs `git` in the project. */
const gitIn = (environment: Pick<Environment, 'spawn'>) => async (...args: string[]): Promise<string> => {
  const { stdin, stdout, stderr, ended } = environment.spawn('git', args);
  const [text, { code }] = await Promise.all([new Response(stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(), ended, stdin.close(), stderr.cancel()]);
  if (code !== 0) throw new Error(`git ${args[0]} ended with ${code}`);
  return text.trim();
};

/** With a button, VS Code shows all of the text. */
async function tellDeleted(): Promise<void> {
  if (await vscode.window.showErrorMessage(WAS_DELETED, 'Restore from File…')) await vscode.commands.executeCommand('cauldron.saveEverything');
}

export async function activate(context: vscode.ExtensionContext): Promise<ContainerTools | undefined> {
  const protocol = context.messagePassingProtocol;
  if (!protocol) {
    void vscode.window.showErrorMessage('Container Tools cannot reach the editor.');
    return undefined;
  }

  const channel = vscodeChannel(protocol);
  const connection = new MessageConnection(channel);
  const docker = new DockerClient(connection);
  const store = new DockerStore(docker, ['container', 'image', 'volume', 'network']);

  const cauldron = new CauldronClient(connection);
  const filesOf = filesThrough(connection);
  const fsProvider = new PlaceFileSystemProvider(cauldron, filesOf, new EditorFiles(context.extensionUri));
  const fileOptions = { isCaseSensitive: true, handlesOverwrite: true };
  const search = new PlaceSearch(filesOf);
  const { previewHome, confirmClose, whyBroken, wasDeleted, whyLost, usesProxy, canSuspend, place, off, terminalKey, files } = await vscode.commands.executeCommand<PageFacts>('_cauldron.about');
  workIn(place, !!off && !usesProxy);
  useKey(terminalKey);
  void vscode.commands.executeCommand('setContext', 'cauldron.usesProxy', usesProxy);
  if (canSuspend) {
    context.subscriptions.push(vscode.commands.registerCommand('cauldron.suspend', () => vscode.commands.executeCommand('_cauldron.suspend')));
  }
  void vscode.commands.executeCommand('setContext', 'cauldron.canSuspend', canSuspend);
  // Cauldron's own files are only there. The engine of a real Docker has none.
  const isOwnWindow = !place && !off && !usesProxy;
  void vscode.commands.executeCommand('setContext', 'cauldron.isOff', !!off);
  void vscode.commands.executeCommand('setContext', 'cauldron.isOwnWindow', isOwnWindow);
  if (whyBroken) showError(`Cauldron crashed and restarted, and your containers are stopped: ${whyBroken}`);
  if (wasDeleted) void tellDeleted();
  if (whyLost) showError(whyLost);
  const clients: Clients = { docker, cauldron };
  if (!usesProxy) {
    bringHome(clients).then((beside) => {
      if (beside.length === 0) return;
      const names = beside.map((path) => path.replace('/root/', '~/')).join(', ');
      void vscode.window.showInformationMessage(`Files of the terminal moved to Cauldron’s home folder. These were there already, so both are kept: ${names}`);
    }, (error) => console.error('The files of the terminal are still in their old place', error));
  }
  const enter = async (place: Place) => {
    const surroundings = await vscode.commands.executeCommand<Surroundings>('_cauldron.enter');
    place.folder = surroundings.folder ?? place.folder;
    if (surroundings.noLogin) void vscode.window.showWarningMessage(`Extensions and agents may miss programs of your shell. ${surroundings.noLogin}`);
    // Until now, the files came from a volume.
    if (!place.container) {
      place.container = surroundings.container;
      workIn(place);
      fsProvider.followAgain();
    }
    return new OpenEnvironment(clients, place, surroundings, true);
  };
  const here = place && { place, environment: enter(place) };
  context.subscriptions.push(vscode.commands.registerCommand('_cauldron.hasMoved', async (folder: string, unsaved: string[]) => {
    const text = `The environment moved to ${folder}. Copy unsaved files before you reload: ${unsaved.map((path) => path.split('/').at(-1)).join(', ')}`;
    return (await vscode.window.showWarningMessage(text, 'Reload')) === 'Reload';
  }));
  void here?.environment.then((environment) => {
    if (!place?.isEnvironment || usesProxy) return;
    void runWhenReady(clients, environment).catch((error) => showError(`Cannot follow the start commands of ${environment.name}: ${messageOf(error)}`));
    context.subscriptions.push(new BusyWatch(cauldron, environment));
  }, (error) => showError(`${place!.name} does not start: ${messageOf(error)}`))
    .catch((error) => showError(`Cannot follow running programs: ${messageOf(error)}`));
  if (place?.isEnvironment && !usesProxy) void here?.environment.then(() => recommendExtensions(cauldron, place.name)).catch(() => {});
  const host = new ViewHost(vscode.Uri.joinPath(context.extensionUri, 'views'), connection, context.workspaceState, previewHome, (action) => void perform(action, bridge), !usesProxy && !off);
  const portWatch = here && !usesProxy ? new PortWatch({ cauldron, store, place, openPreview: (shown, options) => host.open(shown, options) }) : undefined;
  if (portWatch) context.subscriptions.push(portWatch);
  if (here && !usesProxy) {
    const offer = (address?: EditorAddress) => {
      if (address?.port) portWatch?.ignore(address.port);
      return vscode.commands.executeCommand('_cauldron.offerEditor', address);
    };
    const marks = new MarksInEditor(context.workspaceState);
    const closed = new AbortController();
    context.subscriptions.push(marks, { dispose: () => closed.abort() });
    void marks.followSessions(cauldron);
    const agents = here.environment.then(
      async (environment) => followAgents(cauldron, environment, context.workspaceState, {
        store, signal: closed.signal,
        socket: await vscode.commands.executeCommand<string>('_cauldron.editorSocket'),
        offer,
        marks,
        canSuspend,
        // Without a project, there are no limits, and it would reach everything in Cauldron.
        ...(place.isEnvironment && {
          containersFor: (agent: string, session: string) => new ProjectContainers(connection, environment, place.name, { agent, session }),
          maySee: () => checkSight(cauldron, place.name),
        }),
      }),
    ).catch((error) => {
      if (closed.signal.aborted) return;
      console.error('Agents do not find the editor', error);
      void offer();
      return undefined;
    });
    if (canSuspend) context.subscriptions.push(vscode.commands.registerCommand('_cauldron.captureEditorLink', async (id: string, hold: boolean) => {
      await (await agents)?.(id, hold);
    }));
  }
  const bridgeView: Shown = { view: 'bridge', params: {} };
  const bridge = new Bridge({ connection, store, memory: context.globalState, show: () => void host.open(bridgeView), refresh: () => host.refresh(bridgeView) });
  host.bridgeCommand = () => bridge.command;
  host.environment = (place ?? off)?.name;
  if (here?.place.isEnvironment && !usesProxy) host.preview = { ...clients, environment: here.environment };

  const containersProvider = new ContainersTreeProvider(store);
  const imagesProvider = new ImagesTreeProvider(store);
  const sizes = new Sizes(cauldron, store);
  const volumesProvider = new VolumesTreeProvider(store, sizes);
  const networksProvider = new NetworksTreeProvider(store);

  const containersView = vscode.window.createTreeView('cauldron.containers', { treeDataProvider: containersProvider });
  const imagesView = vscode.window.createTreeView('cauldron.images', { treeDataProvider: imagesProvider });
  const volumesView = vscode.window.createTreeView('cauldron.volumes', { treeDataProvider: volumesProvider });
  const networksView = vscode.window.createTreeView('cauldron.networks', { treeDataProvider: networksProvider });

  // A tag can appear or disappear before the next storage count.
  const showImageSum = () => {
    const sum = sizes.sumOfImages(imagesProvider.getChildren());
    if (imagesView.description !== sum) imagesView.description = sum;
  };
  const showSums = () => {
    showImageSum();
    const sum = sizes.sumOfVolumes();
    if (volumesView.description !== sum) volumesView.description = sum;
  };

  // Keep VS Code's context keys and the "Leave site?" close guard in sync with Docker's state.
  let lastConnected: boolean | undefined;
  let lastProblem: string | undefined;
  let lastHasRunning: boolean | undefined;

  const syncState = () => {
    const snapshot = store.getSnapshot();
    const connected = snapshot.status === 'connected';
    const problem = snapshot.status === 'failed' ? explain(snapshot.error, usesProxy).name : '';
    // Nobody has to be asked because of a shell that waits for a command.
    const hasRunning = connected && snapshot.containers.some((c) => ['running', 'restarting'].includes(c.State) && !isOwnTerminal(c));

    if (connected) closeLostFolders(snapshot);
    if (connected !== lastConnected) {
      lastConnected = connected;
      void vscode.commands.executeCommand('setContext', 'cauldron.connected', connected);
      if (connected) void findAdditions(connection);
    }
    if (problem !== lastProblem) {
      lastProblem = problem;
      void vscode.commands.executeCommand('setContext', 'cauldron.problem', problem);
    }
    if (hasRunning !== lastHasRunning) {
      lastHasRunning = hasRunning;
      void vscode.commands.executeCommand('_editor.confirmBeforeClose', hasRunning && confirmClose);
    }
  };

  syncState();
  const unsubscribe = store.subscribe(syncState);

  context.subscriptions.push(
    { dispose: () => { unsubscribe(); store.close(); channel.close(); } },
    fsProvider,
    host,
    sizes,
    sizes.onDidChange(showSums),
    imagesProvider.onDidChangeTreeData(showImageSum),
    vscode.window.registerTerminalLinkProvider(spaceLinks),
    containersProvider,
    imagesProvider,
    volumesProvider,
    networksProvider,
    containersView,
    imagesView,
    volumesView,
    networksView,
    ...['container', 'volume', ...(place ? ['file'] : []), ...(isOwnWindow ? [HOME_SCHEME] : [])].flatMap((scheme) => [
      vscode.workspace.registerFileSystemProvider(scheme, fsProvider, fileOptions),
      vscode.workspace.registerFileSearchProvider2(scheme, search),
      vscode.workspace.registerTextSearchProvider2(scheme, search),
    ]),
    // VS Code asks for this once. After a rebuild, the extensions begin again and it does not.
    ...(vscode.workspace.workspaceFolders ?? []).map(({ uri }) => fsProvider.watch(uri, { recursive: true, excludes: notWatched(uri) })),
    new RoomWatch(cauldron, context.globalState),
    ...(here ? [vscode.commands.registerCommand('cauldron.askWhoCommits', async (command: string) => askBefore(command, gitIn(await here.environment)))] : []),
    host.register('cauldron.timeline', { view: 'timeline', params: {} }),
    bridge,
    new ComposeFiles({ cauldron, docker, store }, host),
    ...(isOwnWindow
      ? [
          new OwnWindow({ cauldron, store, files }),
          vscode.window.registerTerminalLinkProvider(fileLinks(isInCauldron, (place, path) => cauldron.files.stat(place, path).then(() => true, () => false), (place) => nameOfPlace(store, place))),
        ]
      : []),
    ...registerCommands({ docker, cauldron, store, views: { containers: containersView, images: imagesView, volumes: volumesView, networks: networksView }, host, usesProxy, here }),
  );

  /** It gets the keyboard unless somebody has put it somewhere since the window opened, such as in a terminal. */
  const openByItself = async (shown: Shown): Promise<void> => {
    await host.open(shown, { keepsFocus: await vscode.commands.executeCommand<boolean>('_editor.hasKeyboardPlace').then((is) => is, () => false) });
  };
  if (off) {
    context.subscriptions.push(vscode.commands.registerCommand('cauldron.startPlace', async () => {
      try {
        if (!off.isEnvironment) return await docker.containers.start(off.container!);
        // It goes on without anybody who reads it. The page of the project shows how far it is.
        await (await cauldron.environments.open(off.name)).cancel();
      } catch (error) {
        showError(`Cannot start ${off.name}: ${messageOf(error)}`);
      }
    }));
    void openByItself(off.isEnvironment ? { view: 'project', params: { project: off.name } } : { view: 'container', params: { container: off.name } });
  }
  // Tabs from the last time come back on their own.
  const hasTabs = vscode.window.tabGroups.all.some(({ tabs }) => tabs.length > 0);
  // The terminal of a project opens by itself, too, and has the keyboard.
  const openingProject = !hasTabs && place?.isEnvironment === true && !usesProxy;
  if (openingProject) void host.open({ view: 'project', params: { project: place.name } }, { keepsFocus: true });
  else if (!off && !hasTabs && !vscode.workspace.workspaceFolders?.some(({ uri }) => uri.scheme !== HOME_SCHEME)) void openByItself({ view: 'containers', params: {} });

  const exclude = Object.entries(
    vscode.workspace.getConfiguration('files', vscode.workspace.workspaceFolders?.[0]?.uri).get<Record<string, unknown>>('exclude', {}),
  ).flatMap(([pattern, value]) => (value === true ? [pattern] : []));
  const ready = (project: boolean) => vscode.commands.executeCommand('_cauldron.toolsReady', exclude, project);
  if (openingProject) {
    // Only the first Project tab counts. A Preview or a replacement must never hold up Explorer.
    let first: vscode.Tab | undefined;
    const hasProject = () => {
      const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs);
      first ??= tabs[0];
      return !!first && tabs.length === 1 && tabs[0] === first && first.isActive
        && first.input instanceof vscode.TabInputWebview && first.input.viewType.endsWith('cauldron.project');
    };
    let project = hasProject();
    const change = vscode.window.tabGroups.onDidChangeTabs(() => {
      const next = hasProject();
      if (next === project) return;
      project = next;
      void ready(project);
    });
    context.subscriptions.push(change);
    void Promise.resolve(ready(project)).finally(() => change.dispose());
  } else void ready(false);

  return {
    environment: here?.environment ?? Promise.resolve(undefined),
    async open(container) {
      const place = await findPlace(clients, { container });
      return new OpenEnvironment(clients, place, await withLogin(clients, await enterPlace(clients, place)));
    },
    docker,
    connection,
  };
}

/** In the window of Cauldron itself, this is what the plus sign of the terminal opens. All others are in a container. */
const isInCauldron = ({ creationOptions }: vscode.Terminal): boolean => !('shellPath' in creationOptions && creationOptions.shellPath) || creationOptions.shellPath === shellOf(OWN);

/** Those that the dev container of the project names. They can only be other ones after a rebuild, which starts this again. */
async function recommendExtensions(cauldron: CauldronClient, name: string): Promise<void> {
  const environment = (await cauldron.environments.list()).find((one) => one.name === name);
  if (environment?.extensions?.length) await vscode.commands.executeCommand('_editor.showExtensionsAsRecommended', environment.extensions);
}

/** A real Docker cannot save and rewind the machine. */
async function findAdditions(connection: Connection): Promise<void> {
  const { status, body } = await connection.request({ method: 'GET', path: `${CAULDRON_PATH}/state` });
  await body.cancel();
  await vscode.commands.executeCommand('setContext', 'cauldron.canRewind', status === 200);
}

export function deactivate(): void {
  endPrograms();
}
