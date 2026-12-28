// Watches ports opened by programs in the current project and offers a quiet "Port N open" / "Open Preview" notice
// for HTTP servers, obeying VS Code's `remote.autoForwardPorts`, `remote.portsAttributes`, and devcontainer.json.

import * as vscode from 'vscode';
import { isUnsupported, type CauldronClient, type EnvironmentPort, type EnvironmentPortAttributes, type OpenPort } from '@cauldron/api-client';
import type { DockerStore } from '@cauldron/shared';
import type { Shown } from '../../../desktop/src/protocol.ts';
import type { Place } from '../place.ts';
import { isSkippedPort, markPortClaimed, portForwardAction, syncClaimedPorts, type ClaimedPorts, type PortAttributeConfig } from './port-policy.ts';

const RETRY_FOLLOW = 1_000;
/** Generous ceiling for servers that compile on first request (Next.js, Nuxt, SvelteKit, Rails). */
const PROBE_TIMEOUT = 120_000;
const PROBE_RETRY_DELAY = 400;
const HTTP_HEAD = new TextEncoder().encode('HEAD / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
const HTTP_PREFIX = new TextEncoder().encode('HTTP/');

type ProbeOutcome = 'http' | 'other' | 'closed' | 'aborted';

export interface PortWatchOptions {
  cauldron: CauldronClient;
  store: DockerStore;
  place: Place;
  openPreview(shown: Shown, options?: { beside?: boolean; keepsFocus?: boolean }): Promise<void>;
}

export class PortWatch implements vscode.Disposable {
  readonly #options: PortWatchOptions;
  readonly #closing = new AbortController();
  readonly #ignored = new Set<number>();
  /** Currently active `${container}/${port}` keys for this project. */
  #active = new Set<string>();
  /** In-flight HTTP probe abort controllers keyed by `${container}/${port}`, aborted if the port closes. */
  readonly #probing = new Map<string, AbortController>();
  /** Fallback in-page settled state when `_cauldron.syncPortNotices` is unavailable. */
  #handled: ClaimedPorts = {};
  #devcontainerPorts: EnvironmentPort[] = [];
  #devcontainerOtherPorts: EnvironmentPortAttributes | null = null;
  readonly #environmentContainers = new Set<string>();

  constructor(options: PortWatchOptions) {
    this.#options = options;
    void this.#run();
  }

  /** Marks an internal port (such as the editor's MCP listener) so it never triggers a notice. */
  ignore(port: number): void {
    this.#ignored.add(port);
  }

  dispose(): void {
    this.#closing.abort();
    for (const controller of this.#probing.values()) controller.abort();
    this.#probing.clear();
  }

  async #run(): Promise<void> {
    await this.#loadDevcontainerPorts();
    if (!this.#closing.signal.aborted) await this.#follow();
  }

  async #loadDevcontainerPorts(): Promise<void> {
    if (!this.#options.place.isEnvironment) return;
    const list = await this.#options.cauldron.environments.list({ signal: this.#closing.signal }).catch(() => []);
    const own = list.find(({ name }) => name === this.#options.place.name);
    if (!own) return;
    this.#devcontainerPorts = own.ports;
    this.#devcontainerOtherPorts = own.otherPortsAttributes ?? null;
    if (own.container) this.#environmentContainers.add(own.container);
    for (const entry of own.containers) {
      if (entry.container) this.#environmentContainers.add(entry.container);
    }
  }

  async #follow(): Promise<void> {
    const { signal } = this.#closing;
    while (!signal.aborted) {
      try {
        for await (const state of await this.#options.cauldron.network.follow({ signal })) {
          await this.#onPorts(state.ports);
        }
      } catch (error) {
        if (isUnsupported(error)) return;
      }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_FOLLOW));
    }
  }

  #ownContainers(): Set<string> {
    const { place, store } = this.#options;
    const ids = new Set<string>(this.#environmentContainers);
    if (place.container) ids.add(place.container);
    for (const container of store.getSnapshot().containers) {
      if (container.Id === place.container) ids.add(container.Id);
      if (place.isEnvironment) {
        const labels = container.Labels ?? {};
        if (labels['cauldron.environment'] === place.name || labels['com.docker.compose.project'] === place.name) {
          ids.add(container.Id);
        }
      }
    }
    return ids;
  }

  #scope(): string {
    const { place } = this.#options;
    return `${place.isEnvironment ? 'env' : 'container'}:${place.name}`;
  }

  async #syncPorts(activeKeys: string[]): Promise<string[]> {
    try {
      const pending = await vscode.commands.executeCommand<string[]>('_cauldron.syncPortNotices', this.#scope(), activeKeys);
      if (Array.isArray(pending)) return pending;
    } catch {
      // Fall back to in-page tracking if the host command is absent.
    }
    const { next, pending } = syncClaimedPorts(this.#handled, activeKeys, Date.now());
    this.#handled = next;
    return pending;
  }

  async #beginPort(key: string): Promise<boolean> {
    try {
      const acquired = await vscode.commands.executeCommand<boolean>('_cauldron.beginPortNotice', this.#scope(), key);
      if (typeof acquired === 'boolean') return acquired;
    } catch {
      // Fall back to in-page tracking if the host command is absent.
    }
    return true;
  }

  async #finishPort(key: string, settled: boolean, token?: string): Promise<void> {
    if (settled) this.#handled = markPortClaimed(this.#handled, key);
    try {
      await vscode.commands.executeCommand('_cauldron.finishPortNotice', this.#scope(), key, settled, token);
    } catch {
      // In-page fallback already updated above.
    }
  }

  async #unclaimPort(key: string, token: string): Promise<void> {
    if (Object.hasOwn(this.#handled, key)) {
      const next: ClaimedPorts = { ...this.#handled };
      delete next[key];
      this.#handled = next;
    }
    try {
      await vscode.commands.executeCommand('_cauldron.unclaimPortNotice', this.#scope(), key, token);
    } catch {
      // In-page fallback already cleared above.
    }
  }

  async #onPorts(ports: readonly OpenPort[]): Promise<void> {
    const own = this.#ownContainers();
    if (own.size === 0) return;
    const byKey = new Map<string, OpenPort>();
    for (const open of ports) {
      if (!own.has(open.container)) continue;
      byKey.set(`${open.container}/${open.port}`, open);
    }
    this.#active = new Set(byKey.keys());
    for (const [key, controller] of this.#probing) {
      if (!this.#active.has(key)) {
        controller.abort();
        this.#probing.delete(key);
      }
    }
    const pending = await this.#syncPorts([...byKey.keys()]);
    if (this.#closing.signal.aborted) return;
    for (const key of pending) {
      if (this.#probing.has(key)) continue;
      const open = byKey.get(key);
      if (open) void this.#check(open, key);
    }
  }

  async #check(open: OpenPort, key: string): Promise<void> {
    const portClosed = new AbortController();
    this.#probing.set(key, portClosed);
    let acquired = false;
    let settled = false;
    let finished = false;
    const finish = async (markSettled: boolean, token?: string) => {
      if (finished) return;
      finished = true;
      await this.#finishPort(key, markSettled, token);
    };
    try {
      acquired = await this.#beginPort(key);
      if (!acquired || this.#closing.signal.aborted || portClosed.signal.aborted || !this.#active.has(key)) return;

      if (isSkippedPort(open, this.#ignored)) {
        settled = true;
        return;
      }
      const config = vscode.workspace.getConfiguration('remote');
      const action = portForwardAction({
        port: open.port,
        autoForwardPorts: config.get<boolean>('autoForwardPorts', true),
        portsAttributes: config.get<Record<string, PortAttributeConfig>>('portsAttributes'),
        otherPortsAttributes: config.get<PortAttributeConfig>('otherPortsAttributes'),
        devcontainerPorts: this.#devcontainerPorts,
        devcontainerOtherPorts: this.#devcontainerOtherPorts,
      });
      if (action === 'ignore' || action === 'silent') {
        settled = true;
        return;
      }

      const outcome = await this.#probeHttp(open.container, open.port, portClosed.signal);
      if (outcome === 'aborted' || this.#closing.signal.aborted || portClosed.signal.aborted || !this.#active.has(key)) {
        // Leave unsettled so a surviving or replacement window can probe this port.
        return;
      }
      if (outcome !== 'http') {
        settled = true;
        return;
      }

      const address = `http://localhost:${open.hostPort}`;
      if (action === 'openPreview') {
        try {
          await this.#options.openPreview({ view: 'preview', params: { address } }, { beside: true, keepsFocus: true });
        } catch (error) {
          if (!this.#closing.signal.aborted) {
            const detail = error instanceof Error ? error.message : String(error);
            void Promise.resolve(vscode.window.showErrorMessage(`Could not open preview for port ${open.hostPort}: ${detail}`)).catch(() => {});
          }
          // Leave unsettled so finally releases the claim instead of recording a failed open as delivered.
          return;
        }
        settled = true;
        await finish(true);
        return;
      }

      // VS Code's showInformationMessage observes dispatch and later user click or rejection, not visual toast delivery.
      // Dispatch before recording the claim so an interrupted finish reply cannot hide the toast, release the lock
      // without waiting for the person to click, and reverse the claim with a dispatch token if it rejects later.
      const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let dispatchFailed = false;
      let finishDispatched = false;
      void Promise.resolve(vscode.window.showInformationMessage(`Port ${open.hostPort} open`, 'Open Preview')).then(
        async (choice) => {
          if (choice !== 'Open Preview') return;
          try {
            await this.#options.openPreview({ view: 'preview', params: { address } }, { beside: true });
          } catch (error) {
            if (!this.#closing.signal.aborted) {
              const detail = error instanceof Error ? error.message : String(error);
              void Promise.resolve(vscode.window.showErrorMessage(`Could not open preview for port ${open.hostPort}: ${detail}`)).catch(() => {});
            }
          }
        },
        (error) => {
          dispatchFailed = true;
          if (finishDispatched) {
            void this.#unclaimPort(key, token);
          }
          if (!this.#closing.signal.aborted) {
            const detail = error instanceof Error ? error.message : String(error);
            void Promise.resolve(vscode.window.showErrorMessage(`Could not show notice for port ${open.hostPort}: ${detail}`)).catch(() => {});
          }
        },
      );
      if (dispatchFailed || this.#closing.signal.aborted || portClosed.signal.aborted) {
        return;
      }
      settled = true;
      finishDispatched = true;
      await finish(true, token);
      if (dispatchFailed) {
        await this.#unclaimPort(key, token);
      }
    } finally {
      if (this.#probing.get(key) === portClosed) this.#probing.delete(key);
      if (acquired) await finish(settled);
    }
  }

  async #probeHttp(container: string, port: number, portClosed: AbortSignal): Promise<ProbeOutcome> {
    if (this.#closing.signal.aborted || portClosed.aborted) return 'aborted';
    const first = await this.#probeOnce(container, port, portClosed);
    if (first !== 'closed' || this.#closing.signal.aborted || portClosed.aborted) return first === 'closed' ? 'aborted' : first;
    // Retry once only if the connection was refused or closed without any bytes; never send a second
    // HEAD / to a server that answered non-HTTP or timed out while compiling its first page.
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, PROBE_RETRY_DELAY);
      AbortSignal.any([this.#closing.signal, portClosed]).addEventListener('abort', done, { once: true });
    });
    if (this.#closing.signal.aborted || portClosed.aborted) return 'aborted';
    return this.#probeOnce(container, port, portClosed);
  }

  async #probeOnce(container: string, port: number, portClosed: AbortSignal): Promise<ProbeOutcome> {
    const timerController = new AbortController();
    const timer = setTimeout(() => timerController.abort(), PROBE_TIMEOUT);
    const signal = AbortSignal.any([this.#closing.signal, portClosed, timerController.signal]);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    try {
      const connection = await this.#options.cauldron.connect(container, port, { signal });
      writer = connection.writable.getWriter();
      reader = connection.readable.getReader();
      await writer.write(HTTP_HEAD);
      let matched = 0;
      while (matched < HTTP_PREFIX.length) {
        const { value, done } = await reader.read();
        if (value && value.length > 0) {
          for (let i = 0; i < value.length && matched < HTTP_PREFIX.length; i++) {
            if (value[i] !== HTTP_PREFIX[matched]) return 'other';
            matched++;
          }
        }
        if (done) return signal.aborted ? 'aborted' : matched === 0 ? 'closed' : 'other';
      }
      return 'http';
    } catch {
      return signal.aborted ? 'aborted' : 'closed';
    } finally {
      clearTimeout(timer);
      timerController.abort();
      void reader?.cancel().catch(() => {});
      void writer?.close().catch(() => {});
    }
  }
}
