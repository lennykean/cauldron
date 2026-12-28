// The editor in a tab of the extension.

import { isAddress } from '@cauldron/shared';
import { canOpenEditor } from '../../../../../editor/web/editor-recovery.ts';
import { openEditorPage } from '../../../../../editor/web/page.ts';
import { EditorLinkLifecycle } from '../../../../../editor/web/checkpoint-backups.ts';
import { EditorResume } from '../../../../../editor/web/editor-resume.ts';
import { FOLDER, openEngine } from '../../engine.ts';
import { attachExtensionLifecycleOverlay, requestSuspend, subscribeLifecycleState, type ExtensionLifecycleState } from '../../lifecycle-client.ts';
import { loadProxy, saveProxy, watchProxy } from '../../proxy.ts';

if (window === top && !(await canOpenEditor())) await new Promise<never>(() => {});
const wanted = location.hash.slice(1);
if (isAddress(wanted)) {
  // The address has the access token, so it should not stay in the history.
  history.replaceState(null, '', location.pathname);
  await saveProxy(wanted);
}
const proxy = await loadProxy();
watchProxy(() => location.reload());
// Somebody has added the address by hand.
addEventListener('hashchange', () => location.reload());

const running = Promise.withResolvers<void>();
const linkLifecycle = new EditorLinkLifecycle();
const resumeEditors = new EditorResume();
if (!proxy) {
  let warning: HTMLDivElement | undefined;
  const onState = (state: ExtensionLifecycleState) => {
    linkLifecycle.update(state.phase);
    if (state.phase === 'running') running.resolve();
    if (window !== top) return;
    const message = state.phase === 'running' && (state.recoveryError ?? state.checkpointError ?? state.settingsError);
    if (message) {
      if (!warning) {
        warning = document.createElement('div');
        warning.id = 'cauldron-checkpoint-error';
        warning.setAttribute('role', 'alert');
        // Project frames are siblings of the body and make it inert while shown.
        document.documentElement.append(warning);
      }
      warning.textContent = message;
    } else {
      warning?.remove();
      warning = undefined;
    }
  };
  const dispose = window === top ? attachExtensionLifecycleOverlay(onState, undefined, resumeEditors) : subscribeLifecycleState(onState);
  addEventListener('pagehide', dispose, { once: true });
}

await openEditorPage({
  suspend: proxy ? undefined : requestSuspend,
  whenRunning: proxy ? undefined : running.promise,
  linkLifecycle,
  resumeEditors,
  proxy,
  folder: FOLDER,
  openEngine,
  useProxy: saveProxy,
  // Quitting Chrome stops the extension's containers.
  about: (engine) => ({ confirmClose: true, previewHome: engine && null }),
});
