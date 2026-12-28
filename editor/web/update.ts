// Offers Reload in the tab that holds the engine when the server has a newer build of Cauldron, never reloading
// by itself and staying quiet while anything that a reload would end is running or unsaved.

import { isUnsupported, type CauldronClient, type DockerClient } from '../../extension/api-client/src/index.ts';
import { insideOf, markOf, messageOf, nameOf } from '../../extension/shared/src/index.ts';
import type { Tab } from './tab.ts';
import { currentBuild, isOutdated, shouldOfferReload, watchOtherBuilds } from './version.ts';

/** Minimum time between automatic version checks on visibility/focus, and the periodic check interval (ms). */
const MIN_GAP = 5_000;
const CHECK_EVERY = 5 * 60_000;
/** How often to re-check terminal/editor work while outdated and visible (Docker events do not cover in-terminal programs). */
const POLL_BUSY = 3_000;
/** How long to show why a Reload click did nothing when something started running in the meantime. */
const BLOCKED_SHOWN = 5_000;
/** How long to wait for peer windows of the same build to report unsaved files or active debuggers. */
const WORK_PATIENCE = 1_500;

interface WorkAsk {
  asks: string;
}

interface WorkAnswer {
  answers: string;
  reason?: string;
}

const workLock = (build: string): string => `cauldron-update-window ${build}`;
const workChannel = (build: string): string => `cauldron-update-work-${build}`;

/** Registers this VS Code window so the engine tab can check whether it has unsaved files or an active debugger. */
export function answerForWork(look: () => Promise<string | undefined>): void {
  const build = currentBuild();
  if (!build || typeof BroadcastChannel === 'undefined') return;
  void navigator.locks.request(workLock(build), { mode: 'shared' }, () => new Promise<never>(() => {}));
  const channel = new BroadcastChannel(workChannel(build));
  channel.onmessage = async ({ data }: MessageEvent<WorkAsk | WorkAnswer>) => {
    if (!data || !('asks' in data)) return;
    const reason = await look().catch(() => 'A window is busy');
    channel.postMessage({ answers: data.asks, reason } satisfies WorkAnswer);
  };
}

/** Queries every open VS Code window of this build for unsaved files or an active debugger. */
async function askForWork(build: string): Promise<string | undefined> {
  if (typeof BroadcastChannel === 'undefined') return undefined;
  const { held = [] } = await navigator.locks.query();
  const windows = held.filter(({ name }) => name === workLock(build)).length;
  if (windows === 0) return undefined;
  const asks = crypto.randomUUID();
  const channel = new BroadcastChannel(workChannel(build));
  const answers: (string | undefined)[] = [];
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, WORK_PATIENCE);
    channel.onmessage = ({ data }: MessageEvent<WorkAsk | WorkAnswer>) => {
      if (!data || !('answers' in data) || data.answers !== asks) return;
      answers.push(data.reason);
      if (answers.length === windows) {
        clearTimeout(timer);
        resolve();
      }
    };
    channel.postMessage({ asks } satisfies WorkAsk);
  });
  channel.close();
  const reason = answers.find((one) => one !== undefined);
  if (reason) return reason;
  return answers.length < windows ? 'A window is busy' : undefined;
}

export interface UpdateWatch {
  tab: Tab;
  clients(): { docker: DockerClient; cauldron: CauldronClient; gone: AbortSignal };
  isElsewhere(): boolean;
  /** Whether this tab holds the engine. Only the engine tab offers Reload. */
  hasEngine(): boolean;
  /** Reloads this tab and, once it leaves, reloads peer tabs of this build so none grabs the old engine lock. */
  reload(): Promise<void>;
}

export interface UpdateWatcher {
  /** Re-evaluates whether the notice should be shown (e.g. after engine or modal state changes). */
  refresh(): void;
}

/**
 * Returns a short reason (e.g. `"npm run dev is running"`) if reloading now would end a running/paused container,
 * a program/task/agent inside a dev environment or terminal, a debugger, or an unsaved file.
 * An idle dev environment or waiting shell does not block reload.
 */
async function busyReason(ask: { docker: DockerClient; cauldron: CauldronClient }, build: string): Promise<string | undefined> {
  try {
    const { what } = await ask.cauldron.busy();
    if (what) return what;
  } catch (error) {
    if (!isUnsupported(error)) throw error;
  }
  const containers = await ask.docker.containers.list();
  const paused = containers.find(({ State }) => State === 'paused');
  if (paused) return `${nameOf(paused)} is paused`;
  const active = containers.filter(({ State }) => State === 'running' || State === 'restarting');
  const other = active.find((container) => !markOf(container));
  if (other) return `${nameOf(other)} is running`;
  if (active.length > 0) {
    const inside = await insideOf(ask, active.map(({ Id }) => Id));
    if (inside.length > 0) return `${inside[0]!.what} is running`;
  }
  return askForWork(build);
}

export function watchForUpdate({ tab, clients, isElsewhere, hasEngine, reload }: UpdateWatch): UpdateWatcher {
  const own = currentBuild();
  if (!own) return { refresh() {} };

  const checkWork = async () => {
    try {
      return await busyReason(clients(), own);
    } catch (error) {
      return `Cannot check running work: ${messageOf(error)}`;
    }
  };

  let outdated = false;
  let checking = false;
  let lastCheck = -Infinity;
  let notice: HTMLElement | undefined;
  let stopEvents: AbortController | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let blockedTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let refreshAgain = false;
  let active = 0;

  const stopPolling = () => {
    stopEvents?.abort();
    stopEvents = undefined;
    refreshAgain = false;
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePoll = () => {
    if (pollTimer !== undefined || !outdated || !tab.shows(window) || isElsewhere() || !hasEngine()) return;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (document.visibilityState === 'visible') refresh();
      else schedulePoll();
    }, POLL_BUSY);
  };

  const clearBlocked = () => {
    if (blockedTimer !== undefined) {
      clearTimeout(blockedTimer);
      blockedTimer = undefined;
    }
  };

  const hide = () => {
    clearBlocked();
    notice?.remove();
    notice = undefined;
  };

  const showBlocked = (reason: string) => {
    clearBlocked();
    if (!notice?.isConnected) {
      notice = document.createElement('div');
      notice.className = 'update-notice';
      notice.role = 'status';
      (document.querySelector('.monaco-workbench') ?? document.body).append(notice);
    }
    const words = document.createElement('span');
    words.textContent = reason.endsWith('.') ? reason : `${reason}.`;
    notice.replaceChildren(words);
    blockedTimer = setTimeout(() => {
      blockedTimer = undefined;
      notice?.remove();
      notice = undefined;
      refresh();
    }, BLOCKED_SHOWN);
  };

  const show = () => {
    if (blockedTimer !== undefined) return;
    if (notice?.isConnected && notice.querySelector('button')) return;
    notice?.remove();
    notice = document.createElement('div');
    notice.className = 'update-notice';
    notice.role = 'status';
    const words = document.createElement('span');
    words.textContent = 'Cauldron has a newer version.';
    const button = document.createElement('button');
    button.textContent = 'Reload';
    button.onclick = () => {
      button.disabled = true;
      void (async () => {
        if (!hasEngine() || isElsewhere()) return hide();
        const reason = await checkWork();
        if (!button.isConnected) return;
        if (reason) return showBlocked(reason);
        try {
          await reload();
          if (button.isConnected) button.disabled = false;
        } catch (error) {
          if (button.isConnected) showBlocked(`Cannot reload: ${messageOf(error)}`);
        }
      })();
    };
    notice.append(words, button);
    (document.querySelector('.monaco-workbench') ?? document.body).append(notice);
  };

  const refresh = () => {
    if (!outdated || !tab.shows(window) || isElsewhere() || !hasEngine()) {
      active++;
      stopPolling();
      return hide();
    }
    if (inFlight) {
      refreshAgain = true;
      return;
    }
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
    inFlight = true;
    const run = ++active;
    void (async () => {
      try {
        const reason = await checkWork();
        if (run !== active) return;
        const shouldShow = shouldOfferReload({
          isOutdated: outdated,
          isElsewhere: isElsewhere(),
          hasEngine: hasEngine(),
          hasRunning: reason !== undefined,
        });
        if (shouldShow && tab.shows(window)) show();
        else if (blockedTimer === undefined) hide();
      } finally {
        inFlight = false;
        if (run === active && outdated && tab.shows(window) && !isElsewhere() && hasEngine()) {
          if (refreshAgain) {
            refreshAgain = false;
            refresh();
          } else {
            schedulePoll();
          }
        }
      }
    })();
  };

  const startWatching = () => {
    if (!outdated || !tab.shows(window) || isElsewhere() || !hasEngine()) return stopPolling();
    stopEvents?.abort();
    const controller = new AbortController();
    stopEvents = controller;
    const ask = clients();
    const signal = AbortSignal.any([controller.signal, ask.gone]);
    void (async () => {
      try {
        const events = await ask.docker.events({ filters: { event: ['start', 'die', 'stop', 'destroy', 'kill', 'pause', 'unpause'] }, signal });
        for await (const _ of events) refresh();
      } catch {}
    })();
    schedulePoll();
  };

  const check = async (force = false) => {
    if (outdated || checking) return;
    const now = performance.now();
    if (!force && now - lastCheck < MIN_GAP) return;
    checking = true;
    lastCheck = now;
    try {
      if (await isOutdated()) {
        outdated = true;
        startWatching();
        refresh();
      }
    } finally {
      checking = false;
    }
  };

  watchOtherBuilds(() => void check(true));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (outdated) refresh();
    else void check();
  });
  addEventListener('focus', () => {
    if (outdated) refresh();
    else void check();
  });
  setInterval(() => void check(), CHECK_EVERY);
  tab.addEventListener('change', () => {
    startWatching();
    refresh();
  });

  return {
    refresh() {
      startWatching();
      refresh();
    },
  };
}
