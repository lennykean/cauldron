// For the page that has the machine: leads the service workers of previews to it.

import { PreviewAddresses } from '../machine/src/preview-address.ts';
import type { PreviewPlace } from '../machine/src/previews.ts';
import type { FromFrame } from './src/messages.ts';

export interface PreviewHostOptions {
  /** Hands a channel to the machine, where `Previews.serve` takes it. */
  connect(channel: MessagePort, place: PreviewPlace): void;
  /** The origin of the server for previews, without the port in front. Usually that is this page's own origin. */
  home?: string;
}

/**
 * A preview is a page on an origin of its own, so that an app cannot reach the engine. Its service
 * worker finds the machine through a hidden frame here, also when the app is in another tab.
 */
export class PreviewHost {
  readonly #connect: PreviewHostOptions['connect'];
  readonly #home: string;
  readonly #addresses: PreviewAddresses;
  readonly #frames = new Map<number, { element: HTMLIFrameElement; ready: PromiseWithResolvers<void> }>();

  constructor({ connect, home = location.origin }: PreviewHostOptions) {
    this.#connect = connect;
    this.#home = home;
    this.#addresses = new PreviewAddresses(home);
    addEventListener('message', this.#receive);
  }

  /**
   * Makes the preview of a port reachable. Resolves when the browser can show it, whether the app
   * runs already or not. Call this for each TCP port as soon as it is published, so that it also
   * works for tabs that are still open from last time.
   */
  open(port: number): Promise<void> {
    const known = this.#frames.get(port);
    if (known) return known.ready.promise;
    const element = document.createElement('iframe');
    element.src = `${this.#addresses.origin(port)}/.cauldron/frame`;
    // The app is on the same origin, so it can do everything with this frame. It may not leave it.
    element.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    element.title = `Preview of port ${port}`;
    element.hidden = true;
    const ready = Promise.withResolvers<void>();
    this.#frames.set(port, { element, ready });
    document.body.append(element);
    return ready.promise;
  }

  /** Ends all previews. */
  close(): void {
    removeEventListener('message', this.#receive);
    for (const { element } of this.#frames.values()) element.remove();
    this.#frames.clear();
  }

  /** Everything that arrives here can come from an app. All that it gets is what its service worker has anyway. */
  readonly #receive = ({ source, origin, data, ports: [channel] }: MessageEvent<FromFrame>): void => {
    for (const [port, { element, ready }] of this.#frames) {
      if (source !== element.contentWindow || origin !== this.#addresses.origin(port)) continue;
      if (data?.type === 'cauldron-preview-ready') ready.resolve();
      if (data?.type === 'cauldron-preview-connect' && channel) this.#connect(channel, { port, home: this.#home });
    }
  };
}
