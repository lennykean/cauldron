// Commands contributed by Container Tools.

import * as vscode from 'vscode';
import type { AnyPlace, CauldronClient, ContainerSummary, DockerClient, Network, Volume } from '@cauldron/api-client';
import { alsoRemoved, dataOf, imageOf, insideOf, isAddress, markOf, messageOf, nameOf, portText, portUrl, removeContainer, startContainer, stateOf, wordsForData, wordsForInside, type DockerStore } from '@cauldron/shared';
import type { Action, Shown } from '../../../desktop/src/protocol.ts';
import { ENVIRONMENT, FOLDER, type Place, type Wanted } from '../place.ts';
import { mayEnd } from './ending.ts';
import type { OpenEnvironment } from './environment.ts';
import { addressIn, HOME, openFolder, openWish, placeOf } from './folders.ts';
import { showError } from './messages.ts';
import { askForName, newProject } from './new-project.ts';
import { nameOfPlace } from './own-window.ts';
import { pickFiles } from './pick-files.ts';
import { pickPlace } from './places.ts';
import { HERE, mainOf, OWN, shellOf } from '../terminals/addresses.ts';
import type { ViewHost } from './view-host.ts';
import type { ContainerNode, ImageNode, NetworkNode, VolumeNode } from './views.ts';

export interface Views {
  containers: vscode.TreeView<ContainerNode>;
  images: vscode.TreeView<ImageNode>;
  volumes: vscode.TreeView<VolumeNode>;
  networks: vscode.TreeView<NetworkNode>;
}

/** The container that this window works in. */
export interface Here {
  place: Place;
  environment: Promise<OpenEnvironment>;
}

/** See the action `terminal` in desktop/src/protocol.ts. */
type TerminalOptions = Pick<Action & { action: 'terminal' }, 'attach' | 'command' | 'name'>;

export interface CommandParts {
  docker: DockerClient;
  cauldron: CauldronClient;
  store: DockerStore;
  views: Views;
  host: ViewHost;
  usesProxy: boolean;
  here?: Here;
}

export function registerCommands({ docker, cauldron, store, views, host, usesProxy, here }: CommandParts): vscode.Disposable[] {
  const resolveContainer = async (
    arg: ContainerNode | ContainerSummary | string | undefined,
    filter: (container: ContainerSummary) => boolean,
    placeholder: string,
  ): Promise<ContainerSummary | undefined> => {
    if (typeof arg === 'string') {
      const find = () => store.getSnapshot().containers.find((c) => c.Id === arg || nameOf(c) === arg);
      // A view can know a container before this list does.
      const found = find() ?? (await store.refresh('container').then(find));
      if (!found) showError(`There is no container ${arg}`);
      return found;
    }
    const all = store.getSnapshot().containers;
    if (arg && 'container' in arg) return arg.container;
    if (arg && 'Id' in arg) return arg;
    const active = views.containers.activeItem?.container ?? views.containers.selection[0]?.container;
    if (active && filter(active)) return active;
    const choices = all.filter(filter);
    if (choices.length === 0) {
      void vscode.window.showInformationMessage('No matching containers');
      return undefined;
    }
    if (choices.length === 1) return choices[0];
    const picked = await vscode.window.showQuickPick(
      choices.map((container) => ({ label: nameOf(container), description: `${stateOf(container)} · ${markOf(container)?.words ?? imageOf(container)}`, container })),
      { placeHolder: placeholder },
    );
    return picked?.container;
  };

  const resolveImage = async (arg: ImageNode | string | undefined): Promise<{ ref: string; label: string } | undefined> => {
    if (typeof arg === 'string') return { ref: arg, label: arg };
    if (arg && 'ref' in arg) return { ref: arg.ref, label: arg.label };
    const active = views.images.activeItem ?? views.images.selection[0];
    if (active) return { ref: active.ref, label: active.label };
    const choices = store.getSnapshot().images.flatMap((image) => {
      const tags = (image.RepoTags ?? []).filter((t) => t && t !== '<none>:<none>');
      return tags.length > 0 ? tags.map((tag) => ({ label: tag, ref: tag })) : [{ label: image.Id.slice(7, 19), ref: image.Id }];
    });
    if (choices.length === 0) {
      void vscode.window.showInformationMessage('No cached images');
      return undefined;
    }
    return vscode.window.showQuickPick(choices, { placeHolder: 'Image' });
  };

  /** Asks, unless it comes back when somebody needs it. */
  const mayRemove = async (kind: 'image' | 'volume', name: string, question: string): Promise<boolean> => {
    const { things } = await cauldron.kept().catch(() => ({ things: [] }));
    const thing = things.find((thing) => thing.kind === kind && (thing.id === name || thing.names.includes(name)));
    const isEmpty = kind === 'volume' && (await cauldron.files.list({ volume: name }, '/').then((files) => files.length === 0, () => false));
    if (thing && (thing.returns !== 'never' || isEmpty)) return true;
    const by = thing?.lastUser ? ` Last used by ${thing.lastUser.container}.` : '';
    const detail = !thing ? undefined : kind === 'image' ? 'It can’t be pulled or built again.' : `Permanently deletes its files.${by}`;
    return (await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Remove')) === 'Remove';
  };

  const resolveVolume = async (arg: VolumeNode | Volume | string | undefined): Promise<Volume | undefined> => {
    const all = store.getSnapshot().volumes;
    if (typeof arg === 'string') return all.find((v) => v.Name === arg);
    if (arg && 'volume' in arg) return arg.volume;
    if (arg && 'Name' in arg) return arg;
    const active = views.volumes.activeItem?.volume ?? views.volumes.selection[0]?.volume;
    if (active) return active;
    if (all.length === 0) {
      void vscode.window.showInformationMessage('No volumes created');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      all.map((volume) => ({ label: volume.Name, description: volume.Driver, volume })),
      { placeHolder: 'Volume' },
    );
    return picked?.volume;
  };

  const resolveNetwork = async (arg: NetworkNode | Network | string | undefined): Promise<Network | undefined> => {
    const all = store.getSnapshot().networks;
    if (typeof arg === 'string') return all.find((n) => n.Id === arg || n.Name === arg);
    if (arg && 'network' in arg) return arg.network;
    if (arg && 'Id' in arg) return arg;
    const active = views.networks.activeItem?.network ?? views.networks.selection[0]?.network;
    if (active) return active;
    if (all.length === 0) {
      void vscode.window.showInformationMessage('No networks created');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      all.map((network) => ({ label: network.Name, description: network.Driver, network })),
      { placeHolder: 'Network' },
    );
    return picked?.network;
  };

  const workingDirOf = ({ Id }: ContainerSummary) => docker.containers.inspect(Id).then(({ Config }) => Config.WorkingDir || '/', () => '/');

  const naming = (place: AnyPlace) => nameOfPlace(store, place);

  const isHere = ({ Id, Labels }: ContainerSummary) => Id === here?.place.container || (!!here?.place.isEnvironment && Labels[ENVIRONMENT] === here.place.name);
  const isOther = (container: ContainerSummary) => container.State === 'running' && !isHere(container);

  /** In this container, or in the one that the user picks: a shell, a command, or with `attach` the main program. */
  const openTerminal = async (arg?: ContainerNode | ContainerSummary | string, { attach, command = [], name }: TerminalOptions = {}): Promise<vscode.Terminal | undefined> => {
    const container = await resolveContainer(arg, (container) => container.State === 'running', 'Select a running container');
    if (!container) return undefined;
    const { Id, Labels } = container;
    const [program, ...shellArgs] = command;
    return showTerminal({ name: name ?? nameOf(container), shellPath: attach ? mainOf(Id) : shellOf(Id, program), shellArgs, cwd: Labels[FOLDER], iconPath: new vscode.ThemeIcon('package') });
  };

  const showTerminal = (options: vscode.TerminalOptions): vscode.Terminal => {
    const terminal = vscode.window.createTerminal(options);
    terminal.show();
    return terminal;
  };

  /** Where `cauldron` and `docker` work: in Cauldron's own terminal and in dev environments. Another Docker has them everywhere. */
  const understands = ({ creationOptions }: vscode.Terminal): boolean => {
    const path = 'shellPath' in creationOptions ? creationOptions.shellPath : undefined;
    return usesProxy || path === shellOf(OWN) || (path === shellOf(HERE) && !!here?.place.isEnvironment);
  };

  /** The list next to the plus sign of the terminal has all containers that run. */
  const offerTerminals = () => {
    const others = store.getSnapshot().containers.filter(isOther);
    void vscode.commands.executeCommand('_cauldron.offerTerminals', others.map((container) => ({ id: container.Id, name: nameOf(container) })));
  };
  offerTerminals();

  return [
    new vscode.Disposable(store.subscribe(offerTerminals)),

    vscode.commands.registerCommand('cauldron.enterAddress', async (provided?: string) => {
      const address =
        typeof provided === 'string'
          ? provided
          : await vscode.window.showInputBox({
              title: 'Connect to a Real Docker',
              prompt: 'Address that the proxy printed',
              placeHolder: 'http://127.0.0.1:23750/#...',
              validateInput: (value) => (isAddress(value.trim()) ? undefined : 'Paste the complete address, with the part after #.'),
            });
      if (!address?.trim()) return;
      await vscode.commands.executeCommand('_cauldron.useProxy', address.trim());
    }),

    vscode.commands.registerCommand('cauldron.useEngine', () => vscode.commands.executeCommand('_cauldron.useProxy')),

    vscode.commands.registerCommand('cauldron.showContainers', () => host.open({ view: 'containers', params: {} })),

    vscode.commands.registerCommand('cauldron.showNetwork', () => host.open({ view: 'map', params: {} })),

    vscode.commands.registerCommand('cauldron.run', () => host.open({ view: 'run', params: {} })),

    vscode.commands.registerCommand('cauldron.runThis', ({ ref }: ImageNode) => host.open({ view: 'run', params: { image: ref, start: true } })),

    vscode.commands.registerCommand('cauldron.runAnother', async (arg?: ContainerNode | string) => {
      const container = await resolveContainer(arg, () => true, 'Select a container to run another like it');
      if (container) await host.open({ view: 'run', params: { container: container.Id } });
    }),

    vscode.commands.registerCommand('cauldron.pull', () => host.open({ view: 'pull', params: {} })),

    vscode.commands.registerCommand('cauldron.start', async (arg?: ContainerNode | ContainerSummary | string) => {
      const container = await resolveContainer(arg, (c) => c.State !== 'running', 'Select a stopped container to start');
      if (!container) return;
      try {
        await startContainer({ docker, cauldron }, container);
        await store.refresh('container');
      } catch (error) {
        showError(`Cannot start ${nameOf(container)}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.stop', async (arg?: ContainerNode | ContainerSummary | string) => {
      const container = await resolveContainer(arg, (c) => c.State === 'running', 'Select a running container to stop');
      if (!container) return;
      try {
        if (!(await mayEnd({ docker, cauldron }, 'stop', container))) return;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Stopping ${nameOf(container)}…` }, async () => {
          await docker.containers.stop(container.Id);
          await store.refresh('container');
        });
      } catch (error) {
        showError(`Cannot stop ${nameOf(container)}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.restart', async (arg?: ContainerNode | ContainerSummary | string) => {
      const container = await resolveContainer(arg, (c) => c.State === 'running', 'Select a running container to restart');
      if (!container) return;
      try {
        if (!(await mayEnd({ docker, cauldron }, 'restart', container))) return;
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Restarting ${nameOf(container)}…` }, async () => {
          await docker.containers.restart(container.Id);
          await store.refresh('container');
        });
      } catch (error) {
        showError(`Cannot restart ${nameOf(container)}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.removeContainer', async (arg?: ContainerNode | ContainerSummary | string, options?: { skipConfirm?: boolean }) => {
      const container = await resolveContainer(arg, () => true, 'Select a container to remove');
      if (!container) return;
      const name = nameOf(container);
      try {
        const clients = { docker, cauldron };
        const data = await dataOf(clients, [container]);
        const words = wordsForData(data).join(', ');
        const ends = container.State === 'running' ? wordsForInside(await insideOf(clients, [container.Id])) : undefined;
        const withData = 'Remove with Data';
        let choice: string | undefined = 'Remove';
        if (!options?.skipConfirm) {
          const detail = [
            ...(ends ? [`Running: ${ends}`] : container.State === 'running' ? ['It is still running.'] : []),
            'Files changed inside the container are lost.',
            ...(words ? [`“${withData}” permanently deletes ${words}.${alsoRemoved(data, withData)}`] : []),
          ];
          choice = await vscode.window.showWarningMessage(`Remove “${name}”?`, { modal: true, detail: detail.join(' ') }, 'Remove', ...(words ? [withData] : []));
        }
        if (!choice) return;
        await removeContainer(clients, container, data, choice === withData);
        await store.refresh('container');
      } catch (error) {
        showError(`Cannot remove ${name}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.showLogs', async (arg?: ContainerNode | ContainerSummary | string) => {
      const container = await resolveContainer(arg, () => true, 'Select a container to show logs');
      if (!container) return;
      await host.open({ view: 'container', params: { container: container.Id, tab: 'logs' } });
    }),

    vscode.commands.registerCommand('cauldron.openTerminal', openTerminal),

    vscode.commands.registerCommand('cauldron.newTerminal', () => vscode.commands.executeCommand('workbench.action.terminal.new')),

    vscode.commands.registerCommand('cauldron.protectLogins', () => vscode.commands.executeCommand('_cauldron.protectLogins')),
    vscode.commands.registerCommand('cauldron.addSshKey', () => vscode.commands.executeCommand('_cauldron.addSshKey')),

    vscode.commands.registerCommand('cauldron.newProject', (address?: string) => newProject(cauldron, address)),

    // Without anything, it asks. From a view, it knows what the user has clicked on.
    vscode.commands.registerCommand('cauldron.openEnvironment', async (arg?: ContainerNode | (Wanted & { apart?: boolean })) => {
      if (arg && 'kind' in arg) return vscode.commands.executeCommand('_cauldron.go', { container: nameOf(arg.container) });
      const chosen = arg ?? (await pickPlace(store.getSnapshot().containers, here?.place, !usesProxy));
      if (chosen === 'new') return newProject(cauldron);
      if (chosen === 'access') return vscode.commands.executeCommand('cauldron.showAccess');
      const { apart, ...wanted } = chosen ?? {};
      if (chosen) await vscode.commands.executeCommand('_cauldron.go', wanted, { apart });
    }),

    // The windows that show it follow it to its new name.
    vscode.commands.registerCommand('cauldron.renameEnvironment', async (name?: string) => {
      if (!name) return;
      const taken = (await cauldron.environments.list().catch(() => [])).map((other) => other.name);
      const to = await askForName(name, { title: `Rename ${name}`, prompt: 'Containers are recreated: files changed inside them are lost.', taken });
      if (!to || to === name) return;
      try {
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Renaming ${name} to ${to}…` }, async () => {
          for await (const event of await cauldron.environments.rename(name, to)) {
            if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `ended with code ${event.code}`);
          }
        });
      } catch (error) {
        showError(`Cannot rename ${name}: ${messageOf(error)}`);
      }
    }),

    // A project is more than its container. The page asks, because only there one can see what would be gone.
    vscode.commands.registerCommand('cauldron.removeEnvironment', async (name?: string) => {
      if (name) await host.open({ view: 'space', params: { find: name, ask: name } });
    }),

    // From a view: a command that the user can look at before it runs.
    vscode.commands.registerCommand('cauldron.typeInTerminal', async (command: string) => {
      const { activeTerminal } = vscode.window;
      const isAtHome = here?.place.isEnvironment;
      const terminal =
        activeTerminal && understands(activeTerminal)
          ? activeTerminal
          : usesProxy
            ? await openTerminal()
            : showTerminal({ shellPath: shellOf(isAtHome ? HERE : OWN) });
      terminal?.show();
      terminal?.sendText(command, false);
    }),

    vscode.commands.registerCommand('cauldron.openFolder', async (arg?: ContainerNode | ContainerSummary | string, providedPath?: string) => {
      const container = await resolveContainer(arg, () => true, 'Select a container');
      if (!container) return;
      const name = nameOf(container);
      let folderPath = providedPath;
      if (!folderPath) {
        folderPath = await vscode.window.showInputBox({
          title: `Open Folder in ${name}`,
          prompt: 'Path inside the container',
          value: await workingDirOf(container),
          validateInput: (value) => (value.trim().startsWith('/') ? undefined : 'The path has to begin with /'),
        });
      }
      if (!folderPath?.trim()) return;
      await openFolder(addressIn({ container: container.Id }, folderPath.trim()), folderPath.trim() === '/' ? name : `${name}: ${folderPath.trim()}`);
    }),

    // From a view: a folder, or a file, which opens in a tab.
    vscode.commands.registerCommand('cauldron.openFiles', async ({ home, container: wanted, volume, path: wantedPath, line, column }: Omit<Action & { action: 'files' }, 'action'>) => {
      if (home) return openWish({ place: { host: true }, path: wantedPath ?? HOME, line, column }, naming);
      const container = volume ? undefined : await resolveContainer(wanted, () => true, 'Select a container');
      if (!volume && !container) return;
      // A view can know a volume before this list does, and folders of unknown volumes do not stay open.
      if (volume) await store.refresh('volume');
      const path = wantedPath ?? (container ? await workingDirOf(container) : '/');
      await openWish({ place: container ? { container: container.Id } : { volume: volume! }, path, line, column }, naming);
    }),

    vscode.commands.registerCommand('cauldron.openOwnFiles', () => vscode.commands.executeCommand('cauldron.openFiles', { home: true })),

    vscode.commands.registerCommand('cauldron.openPlace', async () => {
      const files = await pickFiles(cauldron, store, naming);
      if (files) await openWish(files, naming);
    }),

    // From the lists in the side bar.
    vscode.commands.registerCommand('cauldron.openItemFiles', (node: ContainerNode | VolumeNode) =>
      openWish({ place: node.kind === 'volume' ? { volume: node.volume.Name } : { container: node.container.Id }, path: '/' }, naming),
    ),

    // From the explorer.
    vscode.commands.registerCommand('cauldron.showInSpace', (uri?: vscode.Uri) => {
      if (!uri) return;
      const [place] = placeOf(uri);
      return host.open({ view: 'space', params: { find: 'volume' in place ? place.volume : naming(place) } });
    }),

    vscode.commands.registerCommand('cauldron.show', (shown: Shown, options?: { beside?: boolean; keepsFocus?: boolean }) => host.open(shown, options)),

    ...Object.entries({ showSpace: '', cleanUp: '', showSpaceOfImages: 'image', showSpaceOfVolumes: 'volume' }).map(([command, find]) =>
      vscode.commands.registerCommand(`cauldron.${command}`, () => host.open({ view: 'space', params: find ? { find } : {} })),
    ),

    // From the menu of the gear, too: see chromeExtension/gear-menu.ts in the editor.
    vscode.commands.registerCommand('cauldron.showLogins', () => host.open({ view: 'logins', params: {} })),
    vscode.commands.registerCommand('cauldron.showSettings', () => host.open({ view: 'settings', params: {} })),

    vscode.commands.registerCommand('cauldron.showAccess', () => here?.place.isEnvironment && host.open({ view: 'access', params: { project: here.place.name } })),

    vscode.commands.registerCommand('cauldron.showDetails', (node?: ContainerNode | ImageNode | VolumeNode | NetworkNode) => {
      switch (node?.kind) {
        case 'container':
          return host.open({ view: 'container', params: { container: node.container.Id } });
        case 'image':
          return host.open({ view: 'image', params: { image: node.ref } });
        case 'volume':
          return host.open({ view: 'volume', params: { volume: node.volume.Name } });
        case 'network':
          return host.open({ view: 'network', params: { network: node.network.Id } });
      }
    }),

    vscode.commands.registerCommand('cauldron.openPort', async (arg?: ContainerNode | ContainerSummary | string) => {
      const container = await resolveContainer(
        arg,
        (c) => (c.Ports ?? []).some((port) => Boolean(portUrl(port))),
        'Select a container with published ports',
      );
      if (!container) return;
      const openable = (container.Ports ?? []).flatMap((port) => {
        const url = portUrl(port);
        return url ? [{ label: portText(port), description: url, url }] : [];
      });
      if (openable.length === 0) return;
      const chosen = openable.length === 1 ? openable[0] : await vscode.window.showQuickPick(openable, { placeHolder: 'Select a port to open' });
      if (!chosen) return;
      await host.open({ view: 'preview', params: { address: chosen.url } }, { beside: true });
    }),

    vscode.commands.registerCommand('cauldron.removeImage', async (arg?: ImageNode | string, options?: { skipConfirm?: boolean }) => {
      const image = await resolveImage(arg);
      if (!image) return;
      if (!options?.skipConfirm && !(await mayRemove('image', image.ref, `Remove image ${image.label}?`))) return;
      try {
        await docker.images.remove(image.ref);
        await store.refresh('image');
      } catch (error) {
        showError(`Cannot remove ${image.label}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.removeVolume', async (arg?: VolumeNode | Volume | string, options?: { skipConfirm?: boolean }) => {
      const volume = await resolveVolume(arg);
      if (!volume) return;
      if (!options?.skipConfirm && !(await mayRemove('volume', volume.Name, `Remove volume ${volume.Name}?`))) return;
      try {
        await docker.volumes.remove(volume.Name);
        await store.refresh('volume');
      } catch (error) {
        showError(`Cannot remove ${volume.Name}: ${messageOf(error)}`);
      }
    }),

    vscode.commands.registerCommand('cauldron.removeNetwork', async (arg?: NetworkNode | Network | string, options?: { skipConfirm?: boolean }) => {
      const network = await resolveNetwork(arg);
      if (!network) return;
      if (!options?.skipConfirm) {
        const choice = await vscode.window.showWarningMessage(`Remove network ${network.Name}?`, { modal: true }, 'Remove');
        if (choice !== 'Remove') return;
      }
      try {
        await docker.networks.remove(network.Id);
        await store.refresh('network');
      } catch (error) {
        showError(`Cannot remove ${network.Name}: ${messageOf(error)}`);
      }
    }),

  ];
}
