// VS Code with the container tools, and the engine behind them. The web page and the Chrome extension both open the
// editor like this.

import { ApiError, CauldronClient, DockerClient, MessageConnection, messagePortChannel, serveMessages, type Environment } from '../../extension/api-client/src/index.ts';
import { openContainerEditor, type PageFacts, type Workbench } from '../../extension/container-tools/page.ts';
import { glob } from '../../extension/container-tools/src/glob.ts';
import { enterPlace, findPlace, wantedIn, withLogin, type Place, type Surroundings, type Wanted } from '../../extension/container-tools/place.ts';
import { ProjectRemoved, RESTART, whenRemoved, type Tell } from '../../extension/container-tools/project.ts';
import { answerForUnsaved } from '../../extension/container-tools/unsaved.ts';
import { ownerOfViews, PreviewAddresses } from '../../machine/src/preview-address.ts';
import { OpenQuestions, showLoginQuestions } from '../../extension/logins/src/index.ts';
import { connectToProxy } from '../../extension/shared/src/index.ts';
import type { EngineEvents, EngineLink } from './engine.ts';
import { editorCheckpointView, EditorLinkLifecycle } from './checkpoint-backups.ts';
import { EditorResume, TOOLS_WAIT } from './editor-resume.ts';
import { offerOlderDrafts } from './older-drafts.ts';
import { SuspendedOverlay } from './suspend-overlay.ts';
import type { WindowState } from './windows.ts';
import { createEnvironmentSettingsBridge } from './environment-settings.ts';
import { AgentPreferencesStore } from './agent-preferences.ts';
import { createAgentPreferencesBridge } from './agent-preferences-bridge.ts';
import { askToKeepData, roomOnDisk, wasDeletedByPerson } from './keep-data.ts';
import { hasMountedHome, newTab, tabAround, takeFiles } from './tab.ts';
import { answerForWork, watchForUpdate, type UpdateWatcher } from './update.ts';
import { currentBuild, isOutdated } from './version.ts';
import './problem.css';
import './tooltips.css';

export interface EditorPageOptions<Link extends EngineLink> {
  /** Finds the engine, or starts it. */
  openEngine(events: EngineEvents): Link;
  /** For work on the tools with a real Docker: the address of the development proxy. Then there is no engine. */
  proxy?: string;
  /** Called with the address that the user has entered, or without one to go back to the engine. */
  useProxy(address?: string): unknown;
  /** Where webviews run, if they can have an origin of their own. See `EditorOptions` in page/open-editor.ts. */
  webviews?: string;
  /** Called each time that the container tools start. Without an engine, there is a real Docker. */
  about(engine: Link | undefined): Pick<PageFacts, 'previewHome' | 'confirmClose'>;
  /** The browser has deleted everything since the last visit. */
  wasDeleted?: boolean;
  /** Storage folder for local OPFS preferences. Defaults to 'cauldron'. */
  folder?: string;
  /** Use the local window owner's lifecycle. The add-on supplies its own action and startup gate. */
  windowSuspend?: boolean;
  suspend?(): Promise<void>;
  whenRunning?: Promise<void>;
  linkLifecycle?: EditorLinkLifecycle;
  resumeEditors?: EditorResume;
}

export async function openEditorPage<Link extends EngineLink>({ openEngine, proxy, useProxy, webviews, about, wasDeleted, folder = 'cauldron', windowSuspend, suspend, whenRunning, resumeEditors, linkLifecycle = new EditorLinkLifecycle() }: EditorPageOptions<Link>): Promise<void> {
  const around = tabAround();
  // A frame fetched after an update would wait on a different shared worker from the tab's engine.
  if (around && currentBuild() !== currentBuild(parent.document)) {
    const message = 'Save work and reload Cauldron to update.';
    around.tell(window, message, true);
    // Open Folder replaces a mounted frame without a pending notice in the parent.
    const actions = [];
    if (hasMountedHome()) {
      actions.push(buttonFor('Return to Cauldron', () => void around.go({})));
    }
    actions.push(buttonFor('Reload Cauldron', () => parent.location.reload()));
    return replaceWithProblem(sentence(message), ...actions);
  }
  askToKeepData().catch(() => {});
  const here = new URL('.', location.href).href;
  let files = takeFiles();
  const resume = around?.resume ?? resumeEditors ?? new EditorResume();
  const tab = around ?? newTab(resume);
  const wanted = wantedIn(location.search);
  const pageOwner = !proxy && windowSuspend;
  const checkpoints = !proxy && Boolean(pageOwner || suspend);
  const startup = pageOwner ? Promise.withResolvers<void>() : undefined;
  let owner: Link | undefined;
  let actionId: string | undefined;
  const overlay = pageOwner && !around ? new SuspendedOverlay({
    onResume: () => { if (actionId) owner?.resume(actionId); },
  }) : undefined;

  function report(message: string): void {
    void opened.then(({ window: ui }) => ui.showInformationMessage(message));
  }

  let recovering = false;
  function beforeRecovery(): void {
    // Stop the overlay's observer from making the recovery dialog inert.
    recovering = true;
    if (overlay) resume.cancel();
    overlay?.close();
  }

  function onState(state: WindowState): void {
    if (recovering) return;
    actionId = state.actionId;
    const { phase } = state;
    linkLifecycle.update(phase);
    const deferred = overlay && resume.deferClose(phase, overlay);
    if (phase === 'running') {
      if (!deferred) overlay?.close();
      startup?.resolve();
      // The parent and every project frame receive the same state from the SharedWorker.
      if (state.message && !around) tab.report(state.message);
    } else if (phase !== 'starting' || overlay?.isOpen) {
      overlay?.show({ phase, error: state.message });
    }
  }

  if (!around && wanted) {
    // The frame says what goes wrong.
    if (!proxy) tab.engine = owner = openEngine({ onNewEngine() {}, onProblem() {}, onState, beforeRecovery, beforeReload: () => tab.allowUnload() });
    return tab.begin();
  }
  /** Why the engine broke, until the container tools have said it to the user. */
  let whyBroken: string | undefined;
  let whyLost: string | undefined;
  /** Whether the container tools have asked for the engine. */
  let haveToolsBegun = false;
  const toolsReady = Promise.withResolvers<readonly string[]>();
  let closed = false;
  if (around) window.addEventListener('pagehide', (event) => {
    if (!event.persisted) closed = true;
  });

  /** The container tools get a new port when they start. */
  async function onNewEngine(reason?: string, waitForFiles = false): Promise<void> {
    if (document.getElementById('problem')) return location.reload();
    whyBroken = reason;
    ask.end();
    linkLifecycle.endSuspension();
    ask = clients();
    surroundings = undefined;
    isKnown = false;
    leaveWhenRemoved();
    updates?.refresh();
    // They have not even begun, for example if the engine of the page before was still there for a moment.
    const isEarly = !haveToolsBegun;
    const workbench = await opened;
    showQuestions();
    if (isEarly) return;
    const here = await place;
    const scheme = here?.isOff ? 'volume' : here ? 'file' : 'cauldron-home';
    await workbench.commands.executeCommand('workbench.action.restartExtensionHost', ...(waitForFiles ? [scheme] : []));
  }

  function reconnect(reason?: string): void {
    const done = resume.reconnecting(window);
    void onNewEngine(reason, !!done).then(() => done?.(), error => {
      console.error('Editor connection failed', error);
      if (done) done(true);
      else if (!closed) report('Editor connection failed.');
    });
  }

  async function onProblem(text: string): Promise<void> {
    // The lifecycle overlay owns startup errors. Keep an existing workbench and its unload veto.
    if (checkpoints) {
      if (readyWorkbench && tab.shows(window)) report('Engine unavailable.');
      return;
    }
    // Later, there may be something in the window that is not saved yet.
    if (!haveToolsBegun && (await globalThis.loadFilesAgain?.())) return;
    showProblem(text, () => engine!.startAgain());
    // No container is running any more, so closing the page does no harm.
    opened.then(({ commands }) => commands.executeCommand('_editor.confirmBeforeClose', false)).catch(() => {});
  }

  /** Whether another version has the engine. Of the pages in this tab, the one that somebody sees says so. */
  let isElsewhere = false;
  let updates: UpdateWatcher | undefined;
  const sayElsewhere = () => {
    const over = document.querySelector<HTMLDialogElement>('#elsewhere');
    if (isElsewhere && tab.shows(window)) return over ? undefined : void showElsewhere();
    // Only `close` gives the keyboard back to what had it.
    over?.close();
    over?.remove();
  };
  tab.addEventListener('change', sayElsewhere);
  function onElsewhere(is: boolean): void {
    isElsewhere = is;
    // Somebody can wait for this frame.
    if (is) tab.ready(window);
    sayElsewhere();
    updates?.refresh();
  }

  // Both start at the same time. Until the engine is there, what VS Code asks it waits.
  const engine = proxy ? undefined : openEngine({ onState, beforeRecovery, onNewEngine: reconnect, onProblem: (text) => void onProblem(text), onElsewhere, beforeReload: () => tab.allowUnload() });
  if (!around) tab.engine = owner = engine;
  const connect = engine ? (...what: Parameters<EngineLink['connect']>) => engine.connect(...what) : throughProxy(proxy!);
  /** The page asks for itself, too: where it is, and what is there. */
  const clients = () => {
    const connection = new MessageConnection(messagePortChannel(connect('page', { canAnswer: true })));
    const gone = new AbortController();
    return {
      docker: new DockerClient(connection), cauldron: new CauldronClient(connection), gone: gone.signal, end: () => gone.abort(),
      get suspension() { return linkLifecycle.suspension; },
    };
  };
  let ask = clients();
  let readyWorkbench: Workbench | undefined;
  tab.onBeforeReload(window, async () => {
    await readyWorkbench?.commands.executeCommand('_editor.confirmBeforeClose', false).catch(() => {});
  });
  answerForWork(async () => {
    // Reload disarms the close prompt in every tab. Only a confirmed empty list permits it.
    const unsaved = await readyWorkbench?.commands.executeCommand('_editor.unsaved', false);
    if (!Array.isArray(unsaved) || unsaved.some((path) => typeof path !== 'string')) return 'A window is busy';
    if (unsaved.length === 1) return `${unsaved[0]!.split('/').at(-1)} is not saved`;
    if (unsaved.length > 1) return `${unsaved.length} files are not saved`;
    if (document.querySelector('.debug-toolbar')?.checkVisibility()) return 'A debugger is running';
    return undefined;
  });
  const activeEngine = () => around?.engine ?? engine;
  updates = watchForUpdate({
    tab,
    clients: () => ask,
    isElsewhere: () => isElsewhere,
    hasEngine: () => Boolean(activeEngine()?.isHere),
    async reload() {
      await tab.allowUnload();
      let left = false;
      const onLeave = () => {
        left = true;
        activeEngine()?.reloadPeers();
      };
      top!.addEventListener('pagehide', onLeave, { once: true });
      top!.location.reload();
      await new Promise<void>((resolve) => setTimeout(resolve, 1_500));
      if (!left) top!.removeEventListener('pagehide', onLeave);
    },
  });
  let surroundings: Promise<Surroundings> | undefined;
  /** The same with what the person's shell adds. `answer` is there as soon as the shell has said it. */
  let entered: { inside: Promise<Surroundings>; all: Promise<Surroundings>; answer?: Surroundings } | undefined;
  /** The container that programs of this window were in last. */
  let container: string | undefined;
  /** The one that the extensions have started with. After a rebuild, a terminal can be in the new one before they are. */
  let extensionsIn: string | undefined;
  /** Whether `surroundings` is there. */
  let isKnown = false;

  // Do not start a project, discover Hot Exit backups, or start tools before the owner decides.
  const running = startup?.promise ?? whenRunning;
  const place = Promise.resolve(running).then(() => wanted
    ? find(wanted).catch((error: Error) => {
        // Nobody has seen this frame yet, and whoever has removed the project knows about it.
        if (error instanceof ProjectRemoved) around?.giveUp(window, error.now ? { environment: error.now } : {});
        whyLost = error.message;
        return undefined;
      })
    : undefined);

  /** After a reload, the first engine can still be the one of the page before, which ends in the middle of this. */
  async function find(wanted: Wanted): Promise<Place> {
    const tell: Tell | undefined = around && ((text, hasFailed) => around.tell(window, text, hasFailed));
    for (;;) {
      const now = ask;
      try {
        const found = await findPlace(now, wanted, { tell });
        tab.bind(window, found, location.search, async (name) => (await ask.docker.containers.inspect(name)).Id);
        return found;
      } catch (error) {
        if (!now.gone.aborted) throw error;
      }
    }
  }

  /** The files are gone then, and another project can have the same name. */
  function leaveWhenRemoved(): void {
    const { cauldron, gone } = ask;
    const wait = async () => {
      const here = await place;
      if (!here) return;
      if (!here.isEnvironment) return followOther(here, gone);
      const now = await whenRemoved(cauldron, here.name, (project) => followContainer(here, project), gone);
      tab.giveUp(window, now ? { environment: now } : {});
    };
    // Without an engine, or with a real Docker, nobody says it.
    wait().catch(() => {});
  }

  let updateUnsavedName: (() => void) | undefined;

  /** The same for a container without a project. */
  async function followOther(here: Place, signal: AbortSignal): Promise<void> {
    const { docker } = ask;
    const events = await docker.events({ filters: { container: [here.container!], event: ['start', 'die', 'destroy', 'rename'] }, signal });
    const look = async () => {
      const current = await docker.containers.inspect(here.container!).catch((error) => (error instanceof ApiError && error.status === 404 ? undefined : Promise.reject(error)));
      if (signal.aborted) return;
      if (!current) return tab.giveUp(window);
      const name = current.Name.replace(/^\//, '');
      if (name !== here.containerName) {
        // The same editor and its files still belong to this ID.
        here.name = here.containerName = name;
        updateUnsavedName?.();
        (await opened).renamePlace?.(name);
      }
      turnTo(here, !current.State.Running);
    };
    await look();
    for await (const _ of events) await look();
  }

  /** What the window waits for, before it is loaded again. */
  let turn: ReturnType<typeof setTimeout> | undefined;

  /**
   * Nobody can work in a container that does not run, and then nothing of this window should go on either: no extension,
   * no language server and no terminal. The only way that ends all of them, whatever somebody has installed, is to load
   * the window again. It comes back in the same way.
   */
  function turnTo(here: Place, isOff: boolean): void {
    clearTimeout(turn);
    turn = undefined;
    if (isOff !== here.isOff) turn = setTimeout(() => void loadAgain(), isOff ? RESTART : 0);
  }

  async function loadAgain(next?: Wanted): Promise<void> {
    const { commands } = await opened;
    // What is not saved comes back with the project.
    await Promise.race([commands.executeCommand('_editor.keep'), new Promise((resolve) => setTimeout(resolve, KEEPING))]).catch(() => {});
    tab.again(window, next);
  }

  let moved: { container: string; folder: string } | undefined;

  /** After a rebuild there is another one, and everything that knows the old one begins again. */
  function followContainer(here: Place, { container: now, state, off, folder }: Environment): void {
    turnTo(here, !!off);
    if (moved && (moved.container !== now || moved.folder !== folder || state !== 'running')) moved = undefined;
    if (!container) return;
    if (now !== container || state !== 'running') {
      // If it is not known yet, somebody waits for the new one already.
      if (isKnown) surroundings = undefined;
      isKnown = false;
    }
    if (!now || now === extensionsIn || state !== 'running') return;
    // Restarting the file provider here would send saves from old editors to unrelated paths in the new container.
    if (folder && folder !== here.folder) return void followFolder(now, folder);
    here.container = container = extensionsIn = now;
    void opened.then(({ commands }) => commands.executeCommand('workbench.action.restartExtensionHost'));
  }

  /**
   * Programs in containers wait while the page asks for a login. Only one of the places in this tab does. The
   * extensions of the editor cannot answer.
   */
  function showQuestions(): void {
    stopQuestions.abort();
    stopQuestions = new AbortController();
    if (tab.shows(window)) void showLoginQuestions({ client: ask.cauldron, open: questions }, stopQuestions.signal);
  }
  let stopQuestions = new AbortController();
  const questions = new OpenQuestions();

  /** The files of a project can say where it is in its container. This window is about another folder then, and begins again. */
  async function followFolder(now: string, folder: string | undefined): Promise<void> {
    const here = (await place)!;
    if (!folder || folder === here.folder || (moved?.container === now && moved.folder === folder)) return;
    const change = moved = { container: now, folder };
    const { commands } = await opened;
    // It belongs to files in the old folder, so it would not come back.
    const unsaved = (await commands.executeCommand('_editor.unsaved', false)) as string[];
    if (moved !== change || (unsaved.length && !(await commands.executeCommand('_cauldron.hasMoved', folder, unsaved)))) return;
    // During the warning another rebuild may have restored the old root.
    if (moved === change) await loadAgain({ environment: here.name });
  }

  /** Whoever starts a program without a shell in this window gets the same answer, until it fails. */
  function enter(): Promise<Surroundings> {
    const inside = inTheContainer();
    if (entered?.inside !== inside) {
      const all = inside.then((around) => withLogin(ask, around));
      entered = { inside, all };
      all.then((around) => entered?.all === all && (entered.answer = around), () => {});
    }
    return entered.all;
  }

  /** For a shell that somebody opens, which does not wait for another one. */
  async function look(): Promise<Surroundings> {
    const inside = inTheContainer();
    return entered?.inside === inside && entered.answer ? entered.answer : inside;
  }

  function inTheContainer(): Promise<Surroundings> {
    surroundings ??= place.then((place) => enterPlace(ask, place!));
    const found = surroundings;
    found.then(
      ({ container: now, folder }) => {
        if (surroundings !== found) return;
        [container, isKnown] = [now, true];
        extensionsIn ??= now;
        void followFolder(now, folder);
      },
      () => surroundings === found && (surroundings = undefined),
    );
    return found;
  }

  /** Whoever asks for it is about to show the server to somebody. */
  function publicAddress(address: string): string | null {
    const { previewHome } = about(engine);
    if (!previewHome) return null;
    const addresses = new PreviewAddresses(previewHome);
    const port = addresses.port(address);
    if (port !== null) engine?.show(port);
    return addresses.toPreview(address);
  }

  /** A server that has just begun to listen is not in the list yet, and its page would have nothing to show. */
  async function ownerOfPage(address: string): Promise<'cauldron' | 'project' | 'other'> {
    const addresses = new PreviewAddresses(location.origin);
    if (addresses.isOurs(address)) return 'cauldron';
    const port = addresses.port(address);
    if (port === null || !engine) return 'other';
    const { container } = await inTheContainer();
    for (let time = 0; time < 10; time++) {
      const open = (await ask.cauldron.network.inspect()).ports.find(({ hostPort }) => hostPort === port);
      if (open) return open.container === container ? 'project' : 'other';
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return 'other';
  }

  /** The project, which stays when its container is made again. A window of a container without a project has only that. */
  async function nameOwnerOfViews(): Promise<string | undefined> {
    const here = await place;
    if (!here) return undefined;
    if (here.isEnvironment) return ownerOfViews((await ask.cauldron.access.get(here.name)).project.id);
    return ownerOfViews((await ask.docker.containers.inspect(here.container!)).Id);
  }

  /** All programs of a container end with it, and it takes a moment until the engine says so. `followContainer` does the rest then. */
  async function containerStillRuns(): Promise<boolean> {
    const before = extensionsIn;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!before || before !== extensionsIn) return false;
    return (await ask.docker.containers.inspect(before)).State.Running;
  }

  const agentPreferencesStore = new AgentPreferencesStore(folder);

  const showing = Promise.withResolvers<void>();
  const host = wanted?.environment ? initialProjectHost() : undefined;
  let projectSelected = false;
  const opened: Promise<Workbench> = openContainerEditor({
    editor: `${here}editor/`,
    extensions: `${here}extensions/`,
    webviews,
    place,
    about() {
      const facts = { ...about(engine), whyBroken, wasDeleted, whyLost, files };
      whyBroken = wasDeleted = whyLost = files = undefined;
      return facts;
    },
    publicAddress,
    ownerOfPage: (address) => ownerOfPage(address).catch(() => 'other' as const),
    wasDeletedByPerson,
    roomOnDisk,
    ownerOfViews: nameOwnerOfViews,
    containerStillRuns,
    usesProxy: !engine,
    clients: () => ask,
    look,
    enter,
    go: (wanted, options) => tab.go(wanted, options),
    questions,
    connect(use) {
      if (checkpoints && !closed && !haveToolsBegun) resume.mount(window, () => report('Editor connection failed.'));
      haveToolsBegun = true;
      // From now on, the views say it.
      void somethingToSee('iframe.webview.ready').then(noteStarted);
      return connect(use ?? 'tools');
    },
    onToolsReady(exclude, project) {
      projectSelected = project;
      toolsReady.resolve(exclude);
      return showing.promise;
    },
    environmentSettings: engine && createEnvironmentSettingsBridge(folder, { fullCheckpoints: checkpoints }),
    startupBackupRecovery: checkpoints ? editorCheckpointView(folder, report, linkLifecycle, async (id, hold) => {
      if (extensionsIn && readyWorkbench) await readyWorkbench.commands.executeCommand('_cauldron.captureEditorLink', id, hold);
    }, whenRunning) : undefined,
    suspend: checkpoints ? async () => {
      try {
        if (suspend) await suspend();
        else await engine!.suspend();
      } catch (error) {
        report(error instanceof Error ? error.message : 'Checkpoint failed.');
      }
    } : undefined,
    agentPreferences: agentPreferencesStore,
    agentPreferencesBridge: createAgentPreferencesBridge(agentPreferencesStore),
    useProxy,
  });
  async function waitToShow(here: Place | undefined): Promise<void> {
    // On a busy PC, the extension host can take several seconds to start container-tools.
    // Do not start the fallback clock until tools have activated, so a person never sees an empty workbench.
    const exclude = await Promise.race([
      toolsReady.promise,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), TOOLS_WAIT)),
    ]);
    if (here && !here.isOff && exclude !== undefined) {
      const hidden = exclude.map(glob);
      const target = here.volume
        ? ({ place: { volume: here.volume.name }, path: here.volume.path } as const)
        : here.container
          ? ({ place: { container: here.container }, path: here.folder } as const)
          : undefined;
      const hasVisible = target
        ? await ask.cauldron.files
            .list(target.place, target.path)
            .then((entries) => entries.some(({ name }) => !hidden.some((pattern) => pattern.test(name))), () => false)
        : false;
      if (hasVisible) {
        await somethingToSee(() => {
          if (document.querySelector('.explorer-folders-view .monaco-list-row')) {
            return !projectSelected || !host || host.ready();
          }
          const sidebar = document.querySelector<HTMLElement>('.part.sidebar');
          const otherViewlet = document.querySelector<HTMLElement>('.part.sidebar .viewlet:not(.explorer-viewlet)');
          const noExplorer = (!!sidebar && sidebar.getBoundingClientRect().width === 0)
            || (!!otherViewlet && otherViewlet.getBoundingClientRect().height > 0);
          return noExplorer && !!document.querySelector('iframe.webview.ready');
        }, FILES_WAIT);
        return;
      }
    }
    await somethingToSee('iframe.webview.ready');
  }
  try {
    const workbench = await opened;
    const here = await place;
    if (closed) return;
    // Show allows edits before the container tools finish starting.
    if (here && !here.isOff) updateUnsavedName = answerForUnsaved(here, (save) => workbench.commands.executeCommand('_editor.unsaved', save) as Promise<string[]>);
    tab.opened(window);
    readyWorkbench = workbench;
    showQuestions();
    // For the tests.
    const publicEditor = { ...workbench };
    delete publicEditor.getEditorBackups;
    delete publicEditor.renamePlace;
    Object.assign(globalThis, { editor: publicEditor });
    tab.addEventListener('change', () => showQuestions());
    await waitToShow(here);
    if (closed) return;
    tab.ready(window, report);
    if (!here) {
      tab.acceptFiles(window, (files) => {
        workbench.commands.executeCommand('_cauldron.showFiles', files).catch((error: Error) => report(`Cannot show files: ${error.message}`));
      });
    }
    if (here && !here.isEnvironment && !proxy && folder === 'cauldron') {
      void offerOlderDrafts(folder, workbench.window, () => !closed && tab.shows(window)).catch(error => console.warn('Older draft notice failed', error));
    }
    updates.refresh();
    leaveWhenRemoved();
  } catch (error) {
    if (closed || await globalThis.loadFilesAgain?.()) return;
    showProblem(`VS Code cannot start: ${(error as Error).message}`, () => location.reload());
    // Somebody waits for this frame, and has to see why nothing comes.
    tab.ready(window);
    throw error;
  } finally {
    host?.dispose();
    showing.resolve();
  }
}

/** A navigation after Tab hands over the keyboard can redirect the first keys to the outer document. */
function initialProjectHost() {
  const loaded = new WeakMap<HTMLIFrameElement, string>();
  const finished = ({ target }: Event) => {
    if (target instanceof HTMLIFrameElement && target.src) loaded.set(target, target.src);
  };
  // Navigation may finish before the tools announce themselves. A failed load also ends the wait.
  document.addEventListener('load', finished, true);
  document.addEventListener('error', finished, true);
  let first: { frame: HTMLIFrameElement; src: string } | undefined;
  return {
    ready() {
      const hosts = [...document.querySelectorAll<HTMLIFrameElement>('iframe.webview[src]')].filter((frame) => {
        const url = URL.parse(frame.src);
        return url?.searchParams.get('extensionId')?.toLowerCase() === 'cauldron.container-tools' && !url.searchParams.has('purpose');
      });
      const frame = hosts[0];
      if (!frame || hosts.length !== 1) return true;
      first ??= { frame, src: frame.src };
      return frame !== first.frame || frame.src !== first.src || loaded.get(frame) === frame.src || frame.classList.contains('ready');
    },
    dispose() {
      document.removeEventListener('load', finished, true);
      document.removeEventListener('error', finished, true);
    },
  };
}

/** In milliseconds. VS Code writes what is not saved a second after the last letter. */
const KEEPING = 3000;
/** Explorer population once container-tools has started and the folder has visible files. */
const FILES_WAIT = 5_000;
/** VS Code is there already, and only its content is missing. */
const LONGEST_WAIT = 4000;

/**
 * Resolves when there is such an element in the window, or after a while without one: a new project has no files
 * for the explorer, and people close the explorer and all tabs.
 */
function somethingToSee(ready: string | (() => boolean), limit = LONGEST_WAIT): Promise<void> {
  const check = typeof ready === 'string' ? () => !!document.querySelector(ready) : ready;
  const end = performance.now() + limit;
  return new Promise((resolve) => {
    const look = () => (check() || performance.now() > end ? resolve() : void setTimeout(look, 30));
    look();
  });
}

/** Takes away the sentence that index.html shows if the start is slow. */
const noteStarted = () => document.getElementById('starting')?.remove();

function throughProxy(address: string): () => MessagePort {
  const connection = connectToProxy(address);
  return () => {
    const { port1, port2 } = new MessageChannel();
    serveMessages(messagePortChannel(port1), connection);
    return port2;
  };
}

/** In place of everything else. */
/** That page works without the engine. */
function linkToFile(): HTMLElement {
  const line = document.createElement('p');
  const link = document.createElement('a');
  link.href = new URL('everything.html#stop', location.href).href;
  link.target = '_top';
  link.textContent = 'Backup and restore…';
  line.append(link, ' · Stops all containers');
  return line;
}

/** In index.html. Another page around this one, such as the extension's, does not have it. */
declare global {
  var loadFilesAgain: (() => Promise<boolean>) | undefined;
}

function replaceWithProblem(...parts: HTMLElement[]): void {
  const problem = document.createElement('main');
  problem.id = 'problem';
  problem.append(...parts);
  document.body.replaceChildren(problem);
}

function showProblem(text: string, tryAgain: () => void): void {
  const button = buttonFor('Try Again', tryAgain);
  replaceWithProblem(sentence(text), button, linkToFile());
  button.focus();
}

/** Over everything else, which stays as it is: there can be something in it that is not saved. */
async function showElsewhere(): Promise<void> {
  const over = document.createElement('dialog');
  over.id = 'elsewhere';
  document.body.append(over);
  if (await isOutdated()) over.append(sentence('Cauldron has a newer version.'), buttonFor('Reload', () => top!.location.reload()));
  else over.append(sentence('Cauldron is open in an older tab. Close that tab.'));
  // Nothing behind it works, so Escape does not take it away. It goes when the other tab does.
  over.setAttribute('closedby', 'none');
  if (over.isConnected) over.showModal();
}

function sentence(text: string): HTMLElement {
  const line = document.createElement('p');
  line.textContent = text;
  return line;
}

function buttonFor(label: string, action: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.textContent = label;
  button.onclick = action;
  return button;
}
