// Which version of Cauldron this page is, and whether the server has another one. build.ts writes a number into the pages.
// The extension has none, and then no version is old.

const BUILD = /<meta name="build" content="(\w+)">/;
const CHANNEL = 'cauldron-version';
/** In milliseconds. */
const [PATIENCE, PAUSE] = [10_000, 200];

/** The build number written by build.ts, or undefined when there is none (such as in the extension). */
export function currentBuild(page = document): string | undefined {
  return page.querySelector<HTMLMetaElement>('meta[name="build"]')?.content || undefined;
}

/** Whether an open tab should offer Reload: only the tab holding the engine, when outdated, with no modal and nothing running. */
export function shouldOfferReload({ isOutdated, isElsewhere, hasEngine, hasRunning }: { isOutdated: boolean; isElsewhere: boolean; hasEngine: boolean; hasRunning: boolean }): boolean {
  return isOutdated && !isElsewhere && hasEngine && !hasRunning;
}

/**
 * Whether the server has another version than this page. If it does not answer within `patience` milliseconds, nobody knows
 * of one. A question that fails is no answer: while the browser starts, requests can end for no reason of the server.
 */
export async function isOutdated(patience = 3000): Promise<boolean> {
  const own = currentBuild();
  if (!own) return false;
  const signal = AbortSignal.timeout(patience);
  for (; !signal.aborted; await new Promise((resolve) => setTimeout(resolve, PAUSE))) {
    try {
      // An address that nobody has asked for before. For the page's own, Brave gives a tab that it brings back the copy
      // now and then, also with `no-store`.
      const answer = await fetch(`${location.pathname}?${crypto.randomUUID()}`, { cache: 'no-store', signal });
      // The pages of the first versions have no number.
      if (answer.ok) return BUILD.exec(await answer.text())?.[1] !== own;
    } catch {}
  }
  return false;
}

/**
 * Tells other open tabs which build this page is, and calls `onOther` when another tab announces a different build.
 * Returns a cleanup function.
 */
export function watchOtherBuilds(onOther: () => void): () => void {
  const own = currentBuild();
  if (!own || typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<{ build?: string }>) => {
    if (data?.build && data.build !== own) onOther();
  };
  channel.postMessage({ build: own });
  return () => channel.close();
}

/**
 * Resolves if this page may start. A tab that the browser brings back gets its page and scripts from the browser's copies,
 * without a question to the server. After an update, that is the old version, or half of it. So such a page asks, and is
 * loaded again if it is old. That happens once, because a page that is loaded again has another type. It can wait for the
 * answer, because the engine needs files of the server as well.
 */
export async function untilCurrent(): Promise<void> {
  const [way] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  if (top !== window || way?.type !== 'back_forward' || !(await isOutdated(PATIENCE))) return;
  location.reload();
  await new Promise<never>(() => {});
}
