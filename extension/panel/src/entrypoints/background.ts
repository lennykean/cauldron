import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { probeDurableState } from '../../../../core/web/probe.ts';
import { isWaiting } from '../../../../editor/web/everything-coming.ts';
import { passDownloads } from '../../../../editor/web/everything-stream.ts';
import { helpScry } from '../../../../scry/src/extension/service-worker.ts';
import { BackgroundLifecycleController, type ControllerSnapshot, type LiveHostState } from '../background-controller.ts';
import { markStopUnderLock, restoreUnavailable } from '../engine-lock.ts';
import { FOLDER, LIFECYCLE_CHANNEL, RESTORE_NEEDS_EDITOR, loadSettings } from '../environment.ts';
import type { ResumeRequest } from '../resume.ts';
import type { OffscreenStartResult, OffscreenStopResult, OffscreenSuspendResult } from '../offscreen-host.ts';

type LifecycleMessage =
  | ({ type: 'cauldron:host-phase'; generation?: number } & LiveHostState)
  | { type: 'cauldron:explicit-stop' }
  | { type: 'cauldron:suspend' }
  | ({ type: 'cauldron:resume' } & ResumeRequest)
  | { type: 'cauldron:start-fresh' }
  | { type: 'cauldron:reconcile' }
  | { type: 'cauldron:get-state' };

export default defineBackground(() => {
  helpScry();
  passDownloads(self as unknown as ServiceWorkerGlobalScope);
  void browser.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

  const machineBase = new URL('/machine/', location.href).href;
  const channel = new BroadcastChannel(LIFECYCLE_CHANNEL);
  const previous = chrome.storage.session.get('cauldronLifecycleState').then(
    (record) => record.cauldronLifecycleState as ControllerSnapshot | undefined,
    () => undefined,
  );
  const controller = new BackgroundLifecycleController({
    previous,
    async applyToolbar(descriptor) {
      await Promise.all([
        browser.action.setIcon({ path: descriptor.iconPaths }),
        browser.action.setTitle({ title: descriptor.title }),
      ]);
    },
    hasOffscreen: () => browser.offscreen.hasDocument(),
    async queryOffscreenPhase() {
      return await browser.runtime.sendMessage({ type: 'cauldron:query-host-phase' }) as LiveHostState | undefined;
    },
    restorePending: isWaiting,
    probeDurable: () => probeDurableState(FOLDER, { base: machineBase }),
    loadSettings,
    async startOffscreen(mode, expectedGeneration, automatic, filesOnly, fallbackAfterRefusal) {
      if (await isWaiting().catch(restoreUnavailable)) throw new Error(RESTORE_NEEDS_EDITOR);
      if (!(await browser.offscreen.hasDocument())) {
        await browser.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Containers run in workers and stay active after the editor closes.',
        });
      }
      const result = await browser.runtime.sendMessage({
        type: 'cauldron:start-engine', mode, expectedGeneration, automatic, filesOnly, fallbackAfterRefusal,
      }) as OffscreenStartResult | undefined;
      if (!result) throw new Error('Offscreen engine unavailable.');
      return result;
    },
    async suspendOffscreen() {
      const result = await browser.runtime.sendMessage({ type: 'cauldron:suspend-engine' }) as OffscreenSuspendResult | undefined;
      if (!result) throw new Error('Suspend unconfirmed.');
      return result;
    },
    async stopOffscreenExplicit() {
      const result = await browser.runtime.sendMessage({ type: 'cauldron:stop-explicit' }) as OffscreenStopResult | undefined;
      if (!result) throw new Error('Stop unconfirmed.');
      return result;
    },
    async closeOffscreen() {
      if (await browser.offscreen.hasDocument()) await browser.offscreen.closeDocument();
    },
    markExplicitStop: markStopUnderLock,
    broadcastState(snapshot) {
      channel.postMessage({ type: 'cauldron:lifecycle-state', snapshot });
      // Carry a failed restore warning through worker sleep, never a startup decision.
      void chrome.storage.session.set({ cauldronLifecycleState: snapshot }).catch((error) => {
        console.error('Session state unavailable', error);
      });
    },
  });

  // Rebuild state on every worker wake. Only the real profile event opts into auto-resume.
  const wake = controller.reconcile('worker-wake');
  browser.runtime.onStartup.addListener(() => { void controller.reconcile('browser-startup'); });
  browser.runtime.onInstalled.addListener(() => { void controller.reconcile('extension-update'); });
  browser.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    const msg = message as LifecycleMessage | undefined;
    if (!msg || typeof msg !== 'object') return undefined;

    let answer: Promise<unknown>;
    switch (msg.type) {
      case 'cauldron:host-phase':
        answer = controller.onHostPhase(msg.hostId, msg.phase, msg.epoch, msg).then((toolbarState) => ({ ok: true, toolbarState }));
        break;
      case 'cauldron:explicit-stop':
        answer = controller.onExplicitStop().then((warning) => ({ ok: true, warning, toolbarState: controller.toolbarState }));
        break;
      case 'cauldron:suspend':
        answer = controller.suspend();
        break;
      case 'cauldron:resume':
        answer = controller.resume(msg);
        break;
      case 'cauldron:start-fresh':
        answer = controller.startFresh();
        break;
      case 'cauldron:reconcile':
        answer = controller.reconcile('view-open').then((result) => ({ ok: true, result }));
        break;
      case 'cauldron:get-state':
        answer = wake.then(() => ({ ok: true, ...controller.snapshot() }));
        break;
      default:
        return undefined;
    }
    void answer.then(sendResponse, (error: unknown) => {
      console.error('Extension lifecycle failed', error);
      sendResponse({ ok: false, error: 'Environment unavailable.' });
    });
    return true;
  });
});
