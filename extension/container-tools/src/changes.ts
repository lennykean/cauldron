// Tells VS Code what programs do to files, so that the explorer, open tabs, and extensions follow.
//
// With `?files=1`, the engine names the files and folders that changed (and marks moved-in folders as
// `moved` so this walks them with the watchers' excludes). When a single entry stands for a whole folder
// (`deleted`, `moved`, or `changed` from remove+recreate in one batch), this also notifies watchers,
// open tabs, and known folders below it and compares against `#known` so replaced files are reported as
// `Deleted`. When too much happens at once the engine sends `entries: null` (with `deleted` paths up to
// the same limit); this walks the watched trees without a time filter and tells every non-excluded file
// (including files in already-known folders) as `Changed` (including new files, because nobody can know
// better after an overflow), plus `Deleted` for watched paths in or below `deleted`.

import * as vscode from 'vscode';
import { ApiError, type CauldronClient, type EntryChange, type AnyPlace } from '@cauldron/api-client';
import type { DirEntry, PlaceFiles } from './files.ts';
import { addressIn, placeOf, topOf } from './folders.ts';
import { glob } from './glob.ts';

const RETRY_AFTER = 1000;
/** Concurrent directory reads during overflow recovery, moved-folder walks, and known-folder refreshes. */
const READ_CONCURRENCY = 8;

const CHANGE_TYPES: Record<EntryChange['kind'], vscode.FileChangeType> = {
  added: vscode.FileChangeType.Created,
  changed: vscode.FileChangeType.Changed,
  deleted: vscode.FileChangeType.Deleted,
  moved: vscode.FileChangeType.Created,
};

/** VS Code watches folders and files one by one. One stream has the news for a whole container or volume. */
interface Follower {
  /** One of its files. */
  uri: vscode.Uri;
  watchers: Set<Watcher>;
  ending: AbortController;
}

interface Watcher {
  /** Undefined if somebody watches one file or folder, and nothing below it. */
  tree?: vscode.Uri;
  /** `tree.path` ending in `/`, for fast prefix checks. */
  root?: string;
  /** Deduplication key for identical recursive watchers. */
  key?: string;
  /** That one file or folder. */
  only?: vscode.Uri;
  /** What was known of it the last time: empty if it was not there, and undefined if nobody has looked. */
  last?: string;
  /** What is of no interest in there. */
  excluded: readonly RegExp[];
}

interface DirInfo {
  key: string;
  checkSelf: boolean;
  isKnown: boolean;
  activeTrees: Watcher[];
}

/** The follower of the files that belong to this window. */
const OWN = 'file:';

export class Changes implements vscode.Disposable {
  readonly #cauldron: CauldronClient;
  readonly #filesOf: (place: AnyPlace) => Promise<PlaceFiles>;
  readonly #tell: (events: vscode.FileChangeEvent[]) => void;
  /** What was in the folders, by their address. */
  readonly #known = new Map<string, readonly DirEntry[]>();
  /** By the address of the container or the volume. */
  readonly #followers = new Map<string, Follower>();

  constructor(cauldron: CauldronClient, filesOf: (place: AnyPlace) => Promise<PlaceFiles>, tell: (events: vscode.FileChangeEvent[]) => void) {
    this.#cauldron = cauldron;
    this.#filesOf = filesOf;
    this.#tell = tell;
  }

  dispose(): void {
    for (const { ending } of this.#followers.values()) ending.abort();
  }

  /** VS Code knows now what is in this folder. */
  remember(folder: vscode.Uri, entries: readonly DirEntry[]): void {
    this.#known.set(folder.toString(), entries);
  }

  follow(uri: vscode.Uri, { recursive = false, excludes = [] }: { recursive?: boolean; excludes?: readonly string[] } = {}): vscode.Disposable {
    const key = uri.scheme === 'file' ? OWN : topOf(uri).toString();
    const follower = this.#followers.get(key) ?? { uri, watchers: new Set(), ending: new AbortController() };
    const watcher: Watcher = recursive
      ? {
          tree: uri,
          root: uri.path.endsWith('/') ? uri.path : `${uri.path}/`,
          key: `${uri.toString()}\0${excludes.join('\0')}`,
          excluded: excludes.map(glob),
        }
      : { only: uri, excluded: [] };
    follower.watchers.add(watcher);
    if (follower.watchers.size === 1) {
      this.#followers.set(key, follower);
      void this.#read(key, follower);
    }
    return new vscode.Disposable(() => {
      if (!follower.watchers.delete(watcher) || follower.watchers.size) return;
      follower.ending.abort();
      if (this.#followers.get(key) === follower) this.#followers.delete(key);
    });
  }

  /** The files of this window come from somewhere else now: from its container, and not from a volume. */
  followAgain(): void {
    const follower = this.#followers.get(OWN);
    if (!follower) return;
    follower.ending.abort();
    follower.ending = new AbortController();
    void this.#read(OWN, follower);
  }

  async #read(key: string, follower: Follower): Promise<void> {
    const { signal } = follower.ending;
    const top = topOf(follower.uri);
    const since = Date.now();
    let hasBegun = false;
    while (!signal.aborted) {
      try {
        let isFirst = true;
        for await (const news of await this.#cauldron.files.changes(placeOf(top)[0], { signal, files: true })) {
          // The news begins with the first line. Something can have happened before it.
          const active = hasBegun ? follower.watchers : new Set<Watcher>();
          if (isFirst) await this.#look(top, null, active, since, hasBegun, undefined);
          else if (news.entries === null) await this.#look(top, null, active, since, true, news.deleted);
          else if (news.entries) await this.#applyEntries(top, news.entries, active);
          else await this.#look(top, news.paths ?? null, active, since, false, undefined);
          hasBegun = true;
          isFirst = false;
        }
      } catch (error) {
        // It is gone, or this is a real Docker, which has no such news.
        if (error instanceof ApiError && [404, 501].includes(error.status)) {
          if (this.#followers.get(key) === follower) this.#followers.delete(key);
          return;
        }
      }
      // The machine has gone back to an earlier moment, for example.
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  /** Builds per-parent watcher lookup tables shared by exact batches and overflow deletions. */
  #matcher(top: vscode.Uri, watchers: ReadonlySet<Watcher>) {
    const [place] = placeOf(top);
    const openDocs = new Set(openIn(top).map(String));
    const onlyTargets = new Set<string>();
    const treeWatchers = uniqueTreeWatchers(watchers);
    for (const { only } of watchers) if (only) onlyTargets.add(only.toString());

    // Strict ancestors of any known folder, open tab, named watcher, or recursive watcher root.
    // A single folder entry (`deleted`, `moved`, `changed`) at one of these paths stands for everything below it.
    const ancestors = new Set<string>();
    const watchParents = new Set<string>();
    for (const key of this.#known.keys()) {
      addStrictAncestors(ancestors, key);
      addWithAncestors(watchParents, key);
    }
    for (const key of openDocs) {
      addStrictAncestors(ancestors, key);
      addWithAncestors(watchParents, parentUriKey(key));
    }
    for (const key of onlyTargets) {
      addStrictAncestors(ancestors, key);
      addWithAncestors(watchParents, key);
    }
    for (const { tree } of treeWatchers) {
      if (!tree) continue;
      const key = tree.toString();
      addStrictAncestors(ancestors, key);
      addWithAncestors(watchParents, parentUriKey(key));
    }

    const dirCache = new Map<string, DirInfo>();
    const infoOf = (parentPath: string): DirInfo => {
      let info = dirCache.get(parentPath);
      if (info) return info;
      const uri = addressIn(place, parentPath);
      const key = uri.toString();
      const activeTrees: Watcher[] = [];
      for (let i = 0; i < treeWatchers.length; i++) {
        const watcher = treeWatchers[i]!;
        if (mayHaveWatchedEntries(uri, watcher)) activeTrees.push(watcher);
      }
      info = { key, checkSelf: watchParents.has(key), isKnown: this.#known.has(key), activeTrees };
      dirCache.set(parentPath, info);
      return info;
    };

    const isInterested = (uri: vscode.Uri, key: string, dir: DirInfo): boolean => {
      if (dir.isKnown || this.#known.has(key) || openDocs.has(key) || onlyTargets.has(key) || onlyTargets.has(dir.key)) return true;
      for (let i = 0; i < dir.activeTrees.length; i++) {
        if (isWatched(uri, dir.activeTrees[i]!)) return true;
      }
      return false;
    };

    return { openDocs, onlyTargets, treeWatchers, ancestors, infoOf, isInterested };
  }

  /** Emits Deleted events for every recursive watcher, named watcher, and open tab strictly below a deleted folder. */
  #emitDeletedDescendants(
    folderKey: string,
    treeWatchers: readonly Watcher[],
    watchers: ReadonlySet<Watcher>,
    told: Set<string>,
    events: vscode.FileChangeEvent[],
  ): void {
    const pushDeleted = (uri: vscode.Uri) => {
      const key = uri.toString();
      if (told.has(key)) return;
      told.add(key);
      events.push({ type: vscode.FileChangeType.Deleted, uri });
    };
    for (const { tree } of treeWatchers) {
      if (tree && isUnder(tree.toString(), folderKey)) pushDeleted(tree);
    }
    for (const watcher of watchers) {
      if (watcher.only && isUnder(watcher.only.toString(), folderKey)) {
        if (watcher.last !== '') pushDeleted(watcher.only);
        watcher.last = '';
      }
    }
    for (const { uri } of vscode.workspace.textDocuments) {
      if (isUnder(uri.toString(), folderKey)) pushDeleted(uri);
    }
  }

  /** Delivers exact file and folder events without listing unseen directories. */
  async #applyEntries(top: vscode.Uri, changes: readonly EntryChange[], watchers: ReadonlySet<Watcher>): Promise<void> {
    const [place] = placeOf(top);
    const { onlyTargets, treeWatchers, ancestors, infoOf, isInterested } = this.#matcher(top, watchers);

    const events: vscode.FileChangeEvent[] = [];
    const emittedKeys = new Set<string>();
    const knownParents = new Set<string>();
    const deleted = new Set<string>();
    const changedByUri = new Map<string, EntryChange['kind']>();
    const movedTreeSet = new Map<string, vscode.Uri>();
    const expectedMovedTrees = new Set<string>();
    const movedDirKeys = new Set<string>();
    const replacedDirKeys = new Set<string>();

    const emit = (type: vscode.FileChangeType, uri: vscode.Uri) => {
      const key = uri.toString();
      emittedKeys.add(key);
      events.push({ type, uri });
    };

    for (const { kind, path } of changes) {
      const slash = path.lastIndexOf('/');
      const parentPath = slash > 0 ? path.slice(0, slash) : '/';
      const dir = infoOf(parentPath);
      if (!dir.checkSelf && dir.activeTrees.length === 0 && kind !== 'moved') continue;

      const uri = addressIn(place, path);
      const key = uri.toString();
      const isAncestor = ancestors.has(key);
      const isKnownSelf = this.#known.has(key);

      if (dir.isKnown) knownParents.add(dir.key);
      if (kind === 'deleted' && (dir.checkSelf || isAncestor)) deleted.add(key);
      if (onlyTargets.has(key)) changedByUri.set(key, kind);

      if (kind === 'changed' && (isKnownSelf || isAncestor || onlyTargets.has(key))) {
        replacedDirKeys.add(key);
      }
      if (kind === 'moved') {
        movedDirKeys.add(key);
        if (isKnownSelf || treeWatchers.some((watcher) => isWatched(uri, watcher))) {
          movedTreeSet.set(key, uri);
        }
        if (isAncestor) {
          for (const { tree } of treeWatchers) {
            if (!tree) continue;
            const treeKey = tree.toString();
            if (isUnder(treeKey, key)) {
              movedTreeSet.set(treeKey, tree);
              expectedMovedTrees.add(treeKey);
            }
          }
        }
      }

      if (kind === 'deleted' && isAncestor) {
        if (!emittedKeys.has(key)) emit(vscode.FileChangeType.Deleted, uri);
        this.#emitDeletedDescendants(key, treeWatchers, watchers, emittedKeys, events);
        continue;
      }

      if (!dir.checkSelf && dir.activeTrees.length === 0) continue;
      if (!isInterested(uri, key, dir)) continue;
      emit(CHANGE_TYPES[kind], uri);
    }

    if (deleted.size > 0 && this.#known.size > 0) {
      for (const cached of this.#known.keys()) {
        if (isDeletedOrUnder(cached, deleted)) this.#known.delete(cached);
      }
    }
    if (events.length > 0) this.#tell(events);

    // Known folders that were replaced (`rm -rf dir && mkdir dir`) need `compare` so removed children emit Deleted.
    const compareFolders = new Set<string>();
    if (replacedDirKeys.size > 0) {
      for (const cached of this.#known.keys()) {
        if (!deleted.has(cached) && isDeletedOrUnder(cached, replacedDirKeys)) compareFolders.add(cached);
      }
    }
    const replacedSubTrees = replacedDirKeys.size > 0
      ? treeWatchers.filter(({ tree }) => tree && !deleted.has(tree.toString()) && isStrictlyUnderAny(tree.toString(), replacedDirKeys))
      : [];
    const hitNamed = [...watchers].filter(({ only }) => {
      if (!only) return false;
      const onlyKey = only.toString();
      if (deleted.size > 0 && isDeletedOrUnder(onlyKey, deleted)) return false;
      return changedByUri.has(onlyKey)
        || isStrictlyUnderAny(onlyKey, movedDirKeys)
        || isStrictlyUnderAny(onlyKey, replacedDirKeys);
    });
    const affectedOpenDocs = movedDirKeys.size > 0 || replacedDirKeys.size > 0
      ? openIn(top).filter((uri) => {
          const docKey = uri.toString();
          if (emittedKeys.has(docKey)) return false;
          return isStrictlyUnderAny(docKey, movedDirKeys) || isStrictlyUnderAny(docKey, replacedDirKeys);
        })
      : [];
    const movedTrees = [...movedTreeSet.values()];
    const parentsToRead = [...knownParents].filter((parent) => !deleted.has(parent) && !compareFolders.has(parent) && !movedDirKeys.has(parent));

    if (
      movedTrees.length === 0
      && compareFolders.size === 0
      && replacedSubTrees.length === 0
      && parentsToRead.length === 0
      && affectedOpenDocs.length === 0
      && hitNamed.every(({ only }) => changedByUri.get(only!.toString()) === 'deleted')
    ) {
      for (const watcher of hitNamed) watcher.last = '';
      return;
    }

    const files = await this.#filesOf(place);
    const followUp: vscode.FileChangeEvent[] = [];

    if (movedTrees.length > 0) {
      const { events: movedEvents, visited } = await this.#walkMoved(place, files, movedTrees, treeWatchers, expectedMovedTrees);
      followUp.push(...movedEvents);
      // Any previously known folder strictly under a moved-over directory that no longer exists was removed by the replacement.
      for (const cached of [...this.#known.keys()]) {
        if (visited.has(cached)) continue;
        if (isStrictlyUnderAny(cached, movedDirKeys)) {
          this.#known.delete(cached);
          if (!movedEvents.some(({ uri }) => uri.toString() === cached)) {
            followUp.push({ type: vscode.FileChangeType.Deleted, uri: vscode.Uri.parse(cached) });
          }
        }
      }
    }

    if (compareFolders.size > 0) {
      await mapPool([...compareFolders], READ_CONCURRENCY, async (key) => {
        const before = this.#known.get(key);
        const folder = vscode.Uri.parse(key);
        const after = await files.readDirectory(place, placeOf(folder)[1]).catch(() => undefined);
        if (!after) {
          this.#known.delete(key);
          if (!emittedKeys.has(key)) followUp.push({ type: vscode.FileChangeType.Deleted, uri: folder });
          return;
        }
        this.#known.set(key, after);
        if (!before) return;
        for (const event of compare(folder, before, after)) {
          const eventKey = event.uri.toString();
          if (event.type !== vscode.FileChangeType.Deleted && emittedKeys.has(eventKey)) continue;
          followUp.push(event);
        }
      });
    }

    if (replacedSubTrees.length > 0) {
      await mapPool(replacedSubTrees, READ_CONCURRENCY, async ({ tree }) => {
        const folder = tree!;
        const after = await files.readDirectory(place, placeOf(folder)[1]).catch(() => undefined);
        if (!after) followUp.push({ type: vscode.FileChangeType.Deleted, uri: folder });
      });
    }

    await mapPool(parentsToRead, READ_CONCURRENCY, async (key) => {
      const folder = vscode.Uri.parse(key);
      const after = await files.readDirectory(place, placeOf(folder)[1]).catch(() => undefined);
      if (after) this.#known.set(key, after);
      else this.#known.delete(key);
    });

    const followUpKeys = new Set(followUp.map(({ uri }) => uri.toString()));
    if (affectedOpenDocs.length > 0) {
      await mapPool(affectedOpenDocs, READ_CONCURRENCY, async (uri) => {
        const docKey = uri.toString();
        if (followUpKeys.has(docKey)) return;
        const parentKey = folderOf(uri);
        const list = this.#known.get(parentKey) ?? (await files.readDirectory(place, placeOf(vscode.Uri.parse(parentKey))[1]).catch(() => undefined));
        const exists = list?.some(({ name }) => uri.path.endsWith(`/${name}`)) ?? false;
        followUp.push({ type: exists ? vscode.FileChangeType.Changed : vscode.FileChangeType.Deleted, uri });
        followUpKeys.add(docKey);
      });
    }

    await mapPool(hitNamed, READ_CONCURRENCY, async (watcher) => {
      const uri = watcher.only!;
      const key = uri.toString();
      if (changedByUri.get(key) === 'deleted') {
        watcher.last = '';
        return;
      }
      const parentKey = folderOf(uri);
      const list = this.#known.get(parentKey) ?? (await files.readDirectory(place, placeOf(vscode.Uri.parse(parentKey))[1]).catch(() => undefined));
      const entry = list?.find(({ name }) => uri.path.endsWith(`/${name}`));
      const now = entry ? `${entry.kind} ${entry.size} ${entry.modified}` : '';
      if (!changedByUri.has(key) && now !== watcher.last && !followUpKeys.has(key)) {
        followUp.push({ type: entry ? vscode.FileChangeType.Created : vscode.FileChangeType.Deleted, uri });
        followUpKeys.add(key);
      }
      watcher.last = now;
      if (
        entry?.kind === 'directory'
        && (movedDirKeys.has(key)
          || replacedDirKeys.has(key)
          || isStrictlyUnderAny(key, movedDirKeys)
          || isStrictlyUnderAny(key, replacedDirKeys))
      ) {
        const children = await files.readDirectory(place, placeOf(uri)[1]).catch(() => undefined);
        if (children) {
          for (const child of children) {
            const childUri = vscode.Uri.joinPath(uri, child.name);
            const childKey = childUri.toString();
            if (emittedKeys.has(childKey) || followUpKeys.has(childKey)) continue;
            followUpKeys.add(childKey);
            followUp.push({ type: vscode.FileChangeType.Created, uri: childUri });
          }
        }
      }
    });

    if (followUp.length > 0) this.#tell(followUp);
  }

  /** Walks moved-in directories with the watchers' excludes, compares against `#known`, and emits non-excluded children as Created. */
  async #walkMoved(
    place: AnyPlace,
    files: PlaceFiles,
    roots: readonly vscode.Uri[],
    treeWatchers: readonly Watcher[],
    expectedTrees: ReadonlySet<string>,
  ): Promise<{ events: vscode.FileChangeEvent[]; visited: Set<string> }> {
    const events: vscode.FileChangeEvent[] = [];
    const visited = new Set<string>();
    const queue = roots.map((uri) => uri.toString());
    const readOne = async (key: string) => {
      const before = this.#known.get(key);
      const folder = vscode.Uri.parse(key);
      const activeTrees = treeWatchers.filter((watcher) => isWatched(folder, watcher));
      if (!before && activeTrees.length === 0 && !expectedTrees.has(key)) return;
      const after = await files.readDirectory(place, placeOf(folder)[1]).catch(() => undefined);
      if (!after) {
        if (before || expectedTrees.has(key)) {
          this.#known.delete(key);
          events.push({ type: vscode.FileChangeType.Deleted, uri: folder });
        }
        return;
      }
      if (before) {
        const afterMap = new Map(after.map((entry) => [entry.name, entry]));
        for (const oldEntry of before) {
          const next = afterMap.get(oldEntry.name);
          if (!next || next.kind !== oldEntry.kind) {
            events.push({ type: vscode.FileChangeType.Deleted, uri: vscode.Uri.joinPath(folder, oldEntry.name) });
          }
        }
        this.#known.set(key, after);
      }
      const openAll = activeTrees.some((watcher) => watcher.excluded.length === 0);
      for (const entry of after) {
        const child = vscode.Uri.joinPath(folder, entry.name);
        const childKey = child.toString();
        const watched = activeTrees.length > 0 && (openAll || activeTrees.some((watcher) => isWatched(child, watcher)));
        if (watched || before) events.push({ type: vscode.FileChangeType.Created, uri: child });
        if (entry.kind === 'directory' && !entry.symlink && !visited.has(childKey)) {
          if (watched || this.#known.has(childKey)) queue.push(childKey);
        }
      }
    };
    while (queue.length > 0) {
      const batch: string[] = [];
      while (queue.length > 0 && batch.length < READ_CONCURRENCY) {
        const key = queue.shift()!;
        if (visited.has(key)) continue;
        visited.add(key);
        batch.push(key);
      }
      await Promise.all(batch.map(readOne));
    }
    return { events, visited };
  }

  /** Looks at these folders again, or at all of them (and watched trees without a time filter on overflow). */
  async #look(
    top: vscode.Uri,
    paths: string[] | null,
    watchers: ReadonlySet<Watcher>,
    since: number,
    walkTrees: boolean,
    deletedPaths: readonly string[] | undefined,
  ): Promise<void> {
    const [place] = placeOf(top);
    const files = await this.#filesOf(place);
    const treeWatchers = uniqueTreeWatchers(watchers);
    const folders = new Set(paths?.map((path) => addressIn(place, path).toString()) ?? this.#foldersIn(top));
    const byName = [...watchers].filter(({ only }) => only && (!paths || isStrictlyUnderAny(only.toString(), folders)));
    const wanted = new Set(byName.map(({ only }) => folderOf(only!)));
    for (const key of wanted) folders.add(key);
    if (walkTrees) for (const { tree } of treeWatchers) if (tree) folders.add(tree.toString());

    const events: vscode.FileChangeEvent[] = [];
    const visited = new Set<string>();
    const queue = [...folders];
    const readOne = async (key: string) => {
      const before = this.#known.get(key);
      const folder = vscode.Uri.parse(key);
      const activeTrees = treeWatchers.filter((watcher) => isWatched(folder, watcher));
      if (!before && !wanted.has(key) && activeTrees.length === 0) return;
      const after = await files.readDirectory(place, placeOf(folder)[1]).catch(() => undefined);
      if (!after) {
        // The folder above it says that it is gone.
        this.#known.delete(key);
        return;
      }
      if (before || !walkTrees || wanted.has(key)) this.#known.set(key, after);
      if (before) {
        const diff = [...compare(folder, before, after)];
        events.push(...diff);
        if (walkTrees && activeTrees.length > 0) {
          // `#known` can already include a file written right before an overflow; tell every non-excluded file as Changed too.
          const seen = new Set(diff.map(({ uri }) => uri.toString()));
          const openAll = activeTrees.some((watcher) => watcher.excluded.length === 0);
          for (const entry of after) {
            if (entry.kind === 'directory') continue;
            const child = vscode.Uri.joinPath(folder, entry.name);
            if (seen.has(child.toString())) continue;
            if (openAll || activeTrees.some((watcher) => isWatched(child, watcher))) {
              events.push({ type: vscode.FileChangeType.Changed, uri: child });
            }
          }
        }
      } else if (walkTrees) {
        // After an overflow there is no time filter: tell every non-excluded file in watched trees as Changed.
        events.push({ type: vscode.FileChangeType.Changed, uri: folder });
        if (activeTrees.length > 0) {
          const openAll = activeTrees.some((watcher) => watcher.excluded.length === 0);
          for (const entry of after) {
            if (entry.kind === 'directory') continue;
            const child = vscode.Uri.joinPath(folder, entry.name);
            if (openAll || activeTrees.some((watcher) => isWatched(child, watcher))) {
              events.push({ type: vscode.FileChangeType.Changed, uri: child });
            }
          }
        }
      } else {
        events.push(...firstNews(folder, after, since));
      }
      if (!walkTrees) return;
      for (const entry of after) {
        if (entry.kind !== 'directory' || entry.symlink) continue;
        const child = vscode.Uri.joinPath(folder, entry.name);
        const childKey = child.toString();
        if (visited.has(childKey)) continue;
        if (activeTrees.some((watcher) => isWatched(child, watcher))) queue.push(childKey);
      }
    };
    while (queue.length > 0) {
      const batch: string[] = [];
      while (queue.length > 0 && batch.length < READ_CONCURRENCY) {
        const key = queue.shift()!;
        if (visited.has(key)) continue;
        visited.add(key);
        batch.push(key);
      }
      await Promise.all(batch.map(readOne));
    }

    const told = new Set(events.map(({ uri }) => uri.toString()));
    if (deletedPaths && deletedPaths.length > 0) {
      const { ancestors, infoOf, isInterested } = this.#matcher(top, watchers);
      const deletedKnown = new Set<string>();
      for (const path of deletedPaths) {
        const slash = path.lastIndexOf('/');
        const parentPath = slash > 0 ? path.slice(0, slash) : '/';
        const dir = infoOf(parentPath);
        if (!dir.checkSelf && dir.activeTrees.length === 0) continue;
        const uri = addressIn(place, path);
        const key = uri.toString();
        const isAncestor = ancestors.has(key);
        if (dir.checkSelf || isAncestor) deletedKnown.add(key);
        if (!told.has(key) && (isAncestor || isInterested(uri, key, dir))) {
          events.push({ type: vscode.FileChangeType.Deleted, uri });
          told.add(key);
        }
        if (isAncestor) this.#emitDeletedDescendants(key, treeWatchers, watchers, told, events);
      }
      if (deletedKnown.size > 0 && this.#known.size > 0) {
        for (const cached of this.#known.keys()) {
          if (isDeletedOrUnder(cached, deletedKnown)) this.#known.delete(cached);
        }
      }
    }
    // Too much has changed to name it.
    if (!paths) {
      for (const { tree } of watchers) {
        if (tree && !told.has(tree.toString())) {
          events.push({ type: vscode.FileChangeType.Changed, uri: tree });
          told.add(tree.toString());
        }
      }
    }
    // VS Code watches the settings of a project by their name, and non-recursive directory watchers (such as `dir/*`)
    // watch one folder without descending. On overflow, report each target and, for watched directories, its direct children.
    const shallowDirs: vscode.Uri[] = [];
    for (const watcher of byName) {
      const uri = watcher.only!;
      const uriKey = uri.toString();
      const entry = this.#known.get(folderOf(uri))?.find(({ name }) => uri.path.endsWith(`/${name}`));
      const now = entry ? `${entry.kind} ${entry.size} ${entry.modified}` : '';
      if (now !== watcher.last && !told.has(uriKey)) {
        events.push({ type: entry ? vscode.FileChangeType.Changed : vscode.FileChangeType.Deleted, uri });
        told.add(uriKey);
      }
      watcher.last = now;
      if (walkTrees && entry?.kind === 'directory') shallowDirs.push(uri);
    }
    if (shallowDirs.length > 0) {
      const seenDirs = new Set<string>();
      await mapPool(shallowDirs, READ_CONCURRENCY, async (dir) => {
        const dirKey = dir.toString();
        if (seenDirs.has(dirKey)) return;
        seenDirs.add(dirKey);
        const children = await files.readDirectory(place, placeOf(dir)[1]).catch(() => undefined);
        if (!children) return;
        if (children.length === 0) {
          // Even an empty watched directory must wake its shallow watcher on overflow.
          if (!told.has(dirKey)) {
            told.add(dirKey);
            events.push({ type: vscode.FileChangeType.Changed, uri: dir });
          }
          return;
        }
        for (const child of children) {
          const childUri = vscode.Uri.joinPath(dir, child.name);
          const childKey = childUri.toString();
          if (told.has(childKey)) continue;
          told.add(childKey);
          events.push({ type: vscode.FileChangeType.Changed, uri: childUri });
        }
      });
    }
    for (const uri of openIn(top)) {
      if (visited.has(folderOf(uri)) && !told.has(uri.toString())) events.push({ type: vscode.FileChangeType.Changed, uri });
    }
    if (events.length > 0) this.#tell(events);
  }

  /** Those that VS Code has looked at, and those with files in tabs. */
  #foldersIn(top: vscode.Uri): string[] {
    const root = top.toString();
    const inside = root.endsWith('/') ? root : `${root}/`;
    const folders = [...this.#known.keys(), ...openIn(top).map(folderOf)];
    return folders.filter((key) => key === root || key.startsWith(inside));
  }
}

/**
 * The files in tabs that can be in this place. VS Code also counts what is no file, such as an untitled one, the box
 * for the message of a commit (`vscode-scm:git/scm0/input`), and its own settings. Such a path can be empty.
 */
function openIn(top: vscode.Uri): vscode.Uri[] {
  const key = top.toString();
  return vscode.workspace.textDocuments.map(({ uri }) => uri).filter((uri) => isUnder(uri.toString(), key));
}

const folderOf = (uri: vscode.Uri): string => vscode.Uri.joinPath(uri, '..').toString();

/** Parent URI string without allocating a new `vscode.Uri`. */
function parentUriKey(uriKey: string): string {
  const schemeEnd = uriKey.indexOf('://');
  const minSlash = schemeEnd >= 0 ? uriKey.indexOf('/', schemeEnd + 3) : uriKey.indexOf('/');
  const slash = uriKey.lastIndexOf('/');
  return slash > minSlash ? uriKey.slice(0, slash) : uriKey.slice(0, minSlash + 1);
}

/** Inserts every strict ancestor directory URI of `uriKey` into `target`. */
function addStrictAncestors(target: Set<string>, uriKey: string): void {
  const schemeEnd = uriKey.indexOf('://');
  const minSlash = schemeEnd >= 0 ? uriKey.indexOf('/', schemeEnd + 3) : uriKey.indexOf('/');
  for (let slash = uriKey.lastIndexOf('/'); slash > minSlash; slash = uriKey.lastIndexOf('/', slash - 1)) {
    const ancestor = uriKey.slice(0, slash);
    if (target.has(ancestor)) return;
    target.add(ancestor);
  }
  target.add(uriKey.slice(0, minSlash + 1));
}

/** Inserts `uriKey` and every ancestor directory URI into `target`. */
function addWithAncestors(target: Set<string>, uriKey: string): void {
  if (target.has(uriKey)) return;
  target.add(uriKey);
  addStrictAncestors(target, uriKey);
}

/** Whether `childKey` is strictly inside directory `folderKey`. */
function isUnder(childKey: string, folderKey: string): boolean {
  const prefix = folderKey.endsWith('/') ? folderKey : `${folderKey}/`;
  return childKey.length > prefix.length && childKey.startsWith(prefix);
}

/** Whether `childKey` is strictly inside any directory in `folders`. */
function isStrictlyUnderAny(childKey: string, folders: ReadonlySet<string>): boolean {
  const schemeEnd = childKey.indexOf('://');
  const minSlash = schemeEnd >= 0 ? childKey.indexOf('/', schemeEnd + 3) : childKey.indexOf('/');
  for (let slash = childKey.lastIndexOf('/'); slash > minSlash; slash = childKey.lastIndexOf('/', slash - 1)) {
    if (folders.has(childKey.slice(0, slash))) return true;
  }
  return folders.has(childKey.slice(0, minSlash + 1));
}

/** Whether `cached` or any ancestor directory of it is in `deleted`. */
function isDeletedOrUnder(cached: string, deleted: ReadonlySet<string>): boolean {
  return deleted.has(cached) || isStrictlyUnderAny(cached, deleted);
}

/** Collapses identical recursive watchers so each unique `(tree, excludes)` runs once per entry. */
function uniqueTreeWatchers(watchers: ReadonlySet<Watcher>): Watcher[] {
  const seen = new Set<string>();
  const unique: Watcher[] = [];
  for (const watcher of watchers) {
    if (!watcher.tree || !watcher.key || seen.has(watcher.key)) continue;
    seen.add(watcher.key);
    unique.push(watcher);
  }
  return unique;
}

async function mapPool<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) await run(items[index++]!);
  });
  await Promise.all(workers);
}

/** Whether entries directly inside `parent` could match `watcher` (including `watcher.tree` itself). */
function mayHaveWatchedEntries(parent: vscode.Uri, watcher: Watcher): boolean {
  const { tree, root } = watcher;
  if (!tree || !root || tree.scheme !== parent.scheme || tree.authority !== parent.authority) return false;
  if (parent.path === tree.path || parent.path.startsWith(root)) return isWatched(parent, watcher);
  // A direct child of `parent` could be `tree` itself (e.g. `tree` created or deleted).
  const parentRoot = parent.path === '/' ? '/' : `${parent.path}/`;
  return tree.path.startsWith(parentRoot) && !tree.path.slice(parentRoot.length).includes('/');
}

function isWatched(folder: vscode.Uri, { tree, root, excluded }: Watcher): boolean {
  if (!tree || !root || tree.scheme !== folder.scheme || tree.authority !== folder.authority) return false;
  if (folder.path !== tree.path && !folder.path.startsWith(root)) return false;
  // A pattern can be for the folder, or for all that is in it.
  const path = folder.path.slice(root.length);
  return !excluded.some((pattern) => pattern.test(path) || pattern.test(`${path}/\0\0`));
}

/** Nobody has looked at this folder before. What has gone from it, nobody can know, so the folder itself is news, too. */
function* firstNews(folder: vscode.Uri, entries: readonly DirEntry[], since: number): Generator<vscode.FileChangeEvent> {
  yield { type: vscode.FileChangeType.Changed, uri: folder };
  for (const { name, kind, modified = 0 } of entries) {
    if (kind !== 'directory' && modified >= since) yield { type: vscode.FileChangeType.Changed, uri: vscode.Uri.joinPath(folder, name) };
  }
}

function* compare(folder: vscode.Uri, before: readonly DirEntry[], after: readonly DirEntry[]): Generator<vscode.FileChangeEvent> {
  const old = new Map(before.map((entry) => [entry.name, entry]));
  for (const { name, kind, size, modified } of after) {
    const uri = vscode.Uri.joinPath(folder, name);
    const known = old.get(name);
    old.delete(name);
    // A folder can have the name of a file that was there before.
    if (known && known.kind !== kind) yield { type: vscode.FileChangeType.Deleted, uri };
    if (known?.kind !== kind) yield { type: vscode.FileChangeType.Created, uri };
    else if (known.size !== size || known.modified !== modified) yield { type: vscode.FileChangeType.Changed, uri };
  }
  for (const name of old.keys()) yield { type: vscode.FileChangeType.Deleted, uri: vscode.Uri.joinPath(folder, name) };
}
