// For whoever shows an app in a frame, such as a view with an address bar.

import { PreviewAddresses } from '../machine/src/preview-address.ts';
import type { AgainFromApp, FromApp, KeyFromApp, ToApp } from './src/messages.ts';

/** What to show around the app. */
export interface PreviewState {
  /** As the app knows it, such as `http://localhost:8080/login`. */
  address: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface PreviewViewOptions {
  /** The origin of the page with the machine, such as `http://cauldron.localhost:2739`. */
  home: string;
  onChange?(state: PreviewState): void;
  /** Cmd+P, or with Shift, while the app has the keyboard. */
  onKey?(key: Pick<KeyFromApp, 'shiftKey' | 'metaKey'>): void;
}

/** What apps may do in their frame. They cannot take over the page around it. */
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock';

/** Browsers round their clocks, in milliseconds. */
const CLOCK = 1;

export class PreviewView {
  readonly #frame: HTMLIFrameElement;
  readonly #addresses: PreviewAddresses;
  readonly #onChange: (state: PreviewState) => void;
  readonly #onKey: NonNullable<PreviewViewOptions['onKey']>;
  #origin = '';
  /** What somebody has asked for, until a page that began after that has said where it is. */
  #asked: { url: string; time: number } | undefined;

  constructor(frame: HTMLIFrameElement, { home, onChange = () => {}, onKey = () => {} }: PreviewViewOptions) {
    this.#frame = frame;
    this.#addresses = new PreviewAddresses(home);
    this.#onChange = onChange;
    this.#onKey = onKey;
    frame.setAttribute('sandbox', SANDBOX);
    // The machine asks who shows an app. An app that hides that looks as if Cauldron did.
    frame.referrerPolicy = 'origin';
    addEventListener('message', this.#receive);
  }

  /** Shows an address such as `http://localhost:8080/login`. Returns false if it is not a published port of this PC. */
  open(address: string): boolean {
    const url = this.url(address);
    if (!url) return false;
    this.#origin = new URL(url).origin;
    this.#asked = { url, time: performance.timeOrigin + performance.now() };
    this.#frame.src = url;
    return true;
  }

  /** The address for a tab of its own, or null if this is not at `localhost`. */
  url(address: string): string | null {
    return this.#addresses.toPreview(address);
  }

  /** Does nothing where the app cannot go. */
  go(action: 'reload' | 'back' | 'forward'): void {
    this.#asked = undefined;
    const message: ToApp = { type: 'cauldron-preview-do', action };
    this.#frame.contentWindow?.postMessage(message, this.#origin);
  }

  close(): void {
    removeEventListener('message', this.#receive);
  }

  readonly #receive = ({ source, origin, data }: MessageEvent<FromApp | KeyFromApp | AgainFromApp>): void => {
    if (source !== this.#frame.contentWindow) return;
    // The app can lead to the preview of another port.
    const local = this.#addresses.toLocal(origin);
    if (local === null) return;
    // The app's own scripts can send this too. All that they get is a search field in front of them.
    if (data?.type === 'cauldron-preview-key') return this.#onKey({ shiftKey: data.shiftKey === true, metaKey: data.metaKey === true });
    if (data?.type !== 'cauldron-preview' && data?.type !== 'cauldron-preview-again') return;
    // The page from before still says something while the next one loads.
    const isFromBefore = this.#asked !== undefined && data.began < this.#asked.time - CLOCK;
    if (data.type === 'cauldron-preview-again') {
      if (isFromBefore) this.#frame.src = this.#asked!.url;
      return;
    }
    if (isFromBefore) return;
    const { address, title, canGoBack, canGoForward } = data;
    this.#asked = undefined;
    this.#origin = origin;
    // The app's own scripts can send this too, and must not pass for another page.
    if (URL.parse(`${address}`)?.origin !== new URL(local).origin) return;
    this.#onChange({ address: `${address}`, title: `${title}`, canGoBack: canGoBack === true, canGoForward: canGoForward === true });
  };
}
