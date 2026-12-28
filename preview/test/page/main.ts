// The page with the machine, and a view that shows apps in a frame, as the desktop does.
import { PreviewHost } from '../../host.ts';
import { PreviewView, type PreviewState } from '../../view.ts';

const worker = new Worker(new URL('worker.js', location.href), { type: 'module' });
const host = new PreviewHost({ connect: (channel, place) => worker.postMessage({ channel, place }, [channel]) });

const states: PreviewState[] = [];
/** What the app has passed on. */
const keys: { shiftKey: boolean; metaKey: boolean }[] = [];
const frame = document.querySelector('iframe')!;
const view = new PreviewView(frame, { home: location.origin, onChange: (state) => states.push(state), onKey: (key) => keys.push(key) });

const page = {
  view,
  states,
  keys,
  isIsolated: crossOriginIsolated,
  start: (relay: string) => worker.postMessage({ relay }),
  /** Which published port leads to which server on this PC. */
  async publish(published: Record<number, number>, projects: Record<number, string> = {}) {
    worker.postMessage({ published, projects });
    await Promise.all(Object.keys(published).map((port) => host.open(Number(port))));
  },
};
export type TestPage = typeof page;
Object.assign(window, { page });
