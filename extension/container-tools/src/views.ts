// Tree data providers for Containers, Images, Volumes, and Networks.

import * as vscode from 'vscode';
import type { ContainerSummary, Network, Volume } from '@cauldron/api-client';
import { imageOf, markOf, nameOf, portText, portUrl, stateOf, type DockerStore } from '@cauldron/shared';
import { imageNodes, type ImageNode } from './image-items.ts';
import { sizeWords, type Sizes } from './sizes.ts';

export type { ImageNode };

export interface ContainerNode {
  kind: 'container';
  container: ContainerSummary;
}

export interface VolumeNode {
  kind: 'volume';
  volume: Volume;
}

export interface NetworkNode {
  kind: 'network';
  network: Network;
}

abstract class StoreTreeProvider<T> implements vscode.TreeDataProvider<T>, vscode.Disposable {
  protected readonly changed = new vscode.EventEmitter<T | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly #unsubscribe: () => void;
  protected readonly store: DockerStore;

  constructor(store: DockerStore) {
    this.store = store;
    this.#unsubscribe = store.subscribe(() => this.changed.fire());
  }

  dispose(): void {
    this.#unsubscribe();
    this.changed.dispose();
  }

  getChildren(element?: T): T[] {
    if (element) return [];
    const snapshot = this.store.getSnapshot();
    if (snapshot.status !== 'connected') return [];
    return this.items();
  }

  getTreeItem(element: T): vscode.TreeItem {
    const item = this.itemFor(element);
    item.command = { command: 'cauldron.showDetails', title: 'Show Details', arguments: [element] };
    return item;
  }

  protected abstract items(): T[];
  protected abstract itemFor(element: T): vscode.TreeItem;
}

export class ContainersTreeProvider extends StoreTreeProvider<ContainerNode> {
  protected items(): ContainerNode[] {
    return this.store.getSnapshot().containers.map((container) => ({ kind: 'container', container }));
  }

  protected itemFor({ container }: ContainerNode): vscode.TreeItem {
    const name = nameOf(container);
    const state = stateOf(container);
    const image = imageOf(container);
    const ports = (container.Ports ?? []).map(portText);
    const hasOpenPort = (container.Ports ?? []).some((port) => Boolean(portUrl(port)));
    const isRunning = container.State === 'running';

    const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
    item.id = container.Id;
    const mark = markOf(container);
    item.description = `${state} · ${mark?.words ?? image}`;
    item.iconPath = iconForContainer(container);
    item.contextValue = ['container', isRunning ? 'running' : 'stopped', hasOpenPort ? 'ports' : ''].filter(Boolean).join(' ');

    const lines = [name, ...(mark ? [mark.about] : []), `State: ${state}`, `Image: ${image}`];
    if (ports.length > 0) lines.push(`Ports: ${ports.join(', ')}`);
    if (container.Command) lines.push(`Command: ${container.Command}`);
    lines.push(`ID: ${container.Id.slice(0, 12)}`);
    // No Markdown: the command comes from the image, and could contain links and pictures.
    item.tooltip = lines.join('\n');
    item.accessibilityInformation = {
      label: [name, state, mark?.words ?? '', image, ports.length > 0 ? `ports ${ports.join(', ')}` : ''].filter(Boolean).join(', '),
    };
    return item;
  }
}

export class ImagesTreeProvider extends StoreTreeProvider<ImageNode> {
  protected items(): ImageNode[] {
    return imageNodes(this.store.getSnapshot().images);
  }

  protected itemFor({ image, ref, label, builtIn }: ImageNode): vscode.TreeItem {
    const size = sizeWords(image.Size);
    const shortId = image.Id.startsWith('sha256:') ? image.Id.slice(7, 19) : image.Id.slice(0, 12);
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
    item.id = `${image.Id}:${ref}`;
    item.description = builtIn ? 'Built in' : size;
    item.iconPath = new vscode.ThemeIcon('layers');
    item.contextValue = builtIn ? 'image builtIn' : 'image removable';
    item.tooltip = `${label}\nSize: ${size}\nID: ${shortId}`;
    item.accessibilityInformation = { label: `${label}, ${builtIn ? 'Built in, ' : ''}${size}` };
    return item;
  }
}

export class VolumesTreeProvider extends StoreTreeProvider<VolumeNode> {
  readonly #sizes: Sizes;
  readonly #sizesChanged: vscode.Disposable;

  constructor(store: DockerStore, sizes: Sizes) {
    super(store);
    this.#sizes = sizes;
    this.#sizesChanged = sizes.onDidChange(() => this.changed.fire());
  }

  override dispose(): void {
    this.#sizesChanged.dispose();
    super.dispose();
  }

  protected items(): VolumeNode[] {
    return this.store.getSnapshot().volumes.map((volume) => ({ kind: 'volume', volume }));
  }

  protected itemFor({ volume }: VolumeNode): vscode.TreeItem {
    const detail = this.#sizes.ofVolume(volume.Name) ?? volume.Driver;
    const item = new vscode.TreeItem(volume.Name, vscode.TreeItemCollapsibleState.None);
    item.id = volume.Name;
    item.description = detail;
    item.iconPath = new vscode.ThemeIcon('database');
    item.contextValue = 'volume';
    item.tooltip = `${volume.Name}\nDriver: ${volume.Driver}`;
    item.accessibilityInformation = { label: `${volume.Name}, ${detail}` };
    return item;
  }
}

export class NetworksTreeProvider extends StoreTreeProvider<NetworkNode> {
  protected items(): NetworkNode[] {
    return this.store.getSnapshot().networks.map((network) => ({ kind: 'network', network }));
  }

  protected itemFor({ network }: NetworkNode): vscode.TreeItem {
    const detail = network.Internal ? `${network.Driver} (internal)` : network.Driver;
    const item = new vscode.TreeItem(network.Name, vscode.TreeItemCollapsibleState.None);
    item.id = network.Id;
    item.description = detail;
    item.iconPath = new vscode.ThemeIcon('globe');
    item.contextValue = 'network';
    item.tooltip = `${network.Name}\nDriver: ${detail}\nID: ${network.Id.slice(0, 12)}`;
    item.accessibilityInformation = { label: `${network.Name}, ${detail}` };
    return item;
  }
}

function iconForContainer({ State, Status, EndedBy, Doing }: ContainerSummary): vscode.ThemeIcon {
  if (Doing) return new vscode.ThemeIcon('sync~spin');
  if (State === 'running') return new vscode.ThemeIcon('vm-running', new vscode.ThemeColor('testing.iconPassed'));
  if (State === 'restarting') return new vscode.ThemeIcon('sync~spin', new vscode.ThemeColor('testing.iconQueued'));
  if (State === 'dead' || (State === 'exited' && !EndedBy && !/^Exited \(0\)/.test(Status))) {
    return new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'));
  }
  return new vscode.ThemeIcon('vm-outline');
}
