// The page that people open: VS Code with the container tools, and the engine behind them.

import { isAddress } from '../../extension/shared/src/index.ts';
import { EngineLink, WindowEngine, type EngineOptions } from './engine.ts';
import { canOpenEditor } from './editor-recovery.ts';
import { forgetRest } from './everything-coming.ts';
import { wasDeleted } from './keep-data.ts';
import { openEditorPage } from './page.ts';
import { tabAround } from './tab.ts';
import { untilCurrent } from './version.ts';
import { staticSite } from './static.ts';

await untilCurrent();
const here = new URL('.', location.href).href;
// Even the stand-in editor shares restored settings. Project frames share the outer page's startup decision.
if (!tabAround() && !(await canOpenEditor({ check: forgetRest }))) await new Promise<never>(() => {});

/** With `?stand-ins` in the address, the page has a few images without files, and a small shell without a kernel. */
const options: EngineOptions = new URLSearchParams(location.search).has('stand-ins')
  ? { parts: 'stand-ins', folder: 'stand-ins' }
  : { parts: 'machine', folder: 'cauldron', base: `${here}machine/`, bridge: staticSite ? undefined : new URL('/bridge', here).href };

/**
 * `npm run dev -- --docker` opens the page with the address of the development proxy after the #. Whoever is at that
 * address answers for the engine, and anybody can write a link. So the server of the page has to say that it has started it.
 */
async function findProxy(): Promise<string | undefined> {
  const address = location.hash.slice(1);
  if (!isAddress(address)) return undefined;
  const { status } = await fetch(new URL(`/development-proxy?${new URLSearchParams({ address })}`, here)).catch(() => ({ status: 0 }));
  return status === 204 ? address : undefined;
}
const proxy = staticSite ? undefined : await findProxy();

await openEditorPage({
  proxy,
  folder: options.folder,
  windowSuspend: options.parts === 'machine',
  wasDeleted: !tabAround() && !proxy && (await wasDeleted(options.folder).catch(() => false)),
  // The frame of a project can close at any time, and the engine should go on.
  openEngine: (events) => (tabAround() ? new EngineLink(options.folder, events) : new WindowEngine(options, events)),
  useProxy(address = '') {
    location.hash = address;
    location.reload();
  },
  // Previews of apps need an origin, and the frames in a webview only have one if the webview has.
  webviews: staticSite ? undefined : `${here.replace('//', '//webview-{{uuid}}.')}editor/webview`,
  about: (engine) => ({ previewHome: staticSite ? undefined : engine && location.origin, confirmClose: !!(tabAround()?.engine ?? engine)?.isHere }),
});
