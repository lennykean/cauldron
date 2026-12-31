// What one tab of the browser shows: Cauldron itself, a project, or another container.
//
// Each of these places has a VS Code of its own. VS Code can only work in one folder, and a project should be as
// somebody has left it when they come back. The first place is in the page itself, and each other one is in a frame
// over it. So the page stays, and with it the engine and everything that runs.

import { addressOf, FILES, wantedIn, type Place as BoundPlace, type Wanted } from '../../extension/container-tools/place.ts';
import type { EditorResume } from './editor-resume.ts';
import './tab.css';

interface Place {
  /** Where the browser finds it again: `?project=shop`. Nothing if it is not there any more. */
  address?: string;
  /** The project keeps this object and updates its container ID after a rebuild. */
  bound?: BoundPlace;
  /** Checks the current owner of a container name before reusing this frame. */
  identify?: (name: string) => Promise<string>;
  window: Window;
  /** Nothing for the one in the page itself. */
  frame?: HTMLIFrameElement;
  /** There is something to see. Until then, the tab shows what it did before. */
  isReady: boolean;
  /** The editor workbench has mounted, even if tools or files are still loading. */
  isOpened: boolean;
  report?: (message: string) => void;
  showFiles?: (files: string) => void;
  title: string;
  /** What has the keyboard when somebody comes back to it. */
  focused?: Element | null;
}

/** The page has its tab here, for the pages in its frames. */
interface Page extends Window {
  cauldronTab?: Tab;
}

/** In milliseconds: until the tab says what it waits for, and until it offers something else to do. */
const NOTICE = 600;
const PATIENCE = 12_000;

/** Says `change` when it shows another place. */
export class Tab extends EventTarget {
  readonly resume: EditorResume;
  /** The page's own way to the engine, which may be in this page. */
  engine?: { readonly isHere: boolean; reloadPeers(): void };
  readonly #disarmClose = new Map<Window, () => Promise<void>>();
  readonly #pendingMessages = new Set<string>();
  #places: Place[];
  #shown: Place;
  /** Where somebody wants to go. The same as the shown one, unless it takes a moment. */
  #wanted: Place;
  #checking?: symbol;
  #pendingFiles?: string;
  /** Takes away what the tab says while somebody waits. */
  #endNotice = () => {};
  #changeNotice: (text: string, hasFailed: boolean) => void = () => {};
  #revealShow = () => {};

  constructor(resume: EditorResume) {
    super();
    this.resume = resume;
    const first: Place = { address: addressFor(), window, isReady: true, isOpened: true, title: document.title };
    this.#places = [first];
    this.#shown = this.#wanted = first;
    this.#followTitle(first);
    addEventListener('popstate', () => this.#goTo(addressFor()));
  }

  /** The page itself only has the engine then, and its place gets a frame like all others. So that one can be loaded again. */
  begin(): void {
    const { address } = this.#shown;
    delete this.#shown.address;
    this.#goTo(address!);
  }

  /** Projects outlive a work-container ID. A plain container keeps its ID across renames. */
  bind(window: Window, here: BoundPlace, search: string, identify: (name: string) => Promise<string>): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place?.frame || place.address === undefined) return;
    // A short ID or a new container may lead to a workbench that already has edits.
    const resolved = here.isEnvironment ? { environment: here.name } : { container: here.container };
    if (!place.bound && this.#bound(resolved)) return this.#goTo(addressFor(resolved));
    place.bound = here;
    place.identify = wantedIn(search)?.container ? identify : undefined;
    // Open Folder navigates just this frame. Only record a navigation that actually took place.
    const address = addressFor(resolved, search);
    if (place.address !== address) {
      place.address = address;
      if (addressFor(undefined, search) !== address) window.history.replaceState(window.history.state, '', whole(address));
      if (this.#shown === place) history.replaceState(history.state, '', whole(address));
    }
    if (place.isReady) {
      delete place.focused;
      this.#followTitle(place);
    }
  }

  /** Loads a place again, because it has become something else. Until there is something to see, it stays. */
  again(window: Window, next?: Wanted): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place?.frame || place.address === undefined) return;
    const address = next ? addressFor(next) : place.address;
    // Then it goes away as soon as another one is shown.
    delete place.address;
    if (place === this.#wanted) this.#goTo(address);
    else if (place !== this.#shown) this.#remove(place);
  }

  /** Shows another place as soon as there is something to see, or with `apart` in a tab of its own. */
  async go(wanted: Wanted, { apart }: { apart?: boolean } = {}): Promise<void> {
    // With an opener, it would share the thread and the memory of this one.
    if (apart) return void open(whole(addressFor(wanted)), '_blank', 'noopener');
    if (wanted.files) {
      this.#goTo(addressFor({}), wanted.files);
      return this.#passFiles();
    }
    const name = wanted.container;
    const previous = this.#places.find((place) =>
      place.address !== undefined && place.identify && place.bound?.containerName === name);
    if (name && previous?.identify) {
      // A rename can leave another container with this name.
      const checking = this.#checking = Symbol();
      try {
        const container = await previous.identify(name);
        if (checking !== this.#checking) return;
        wanted = { container };
      } catch (error) {
        if (checking !== this.#checking) return;
        this.#checking = undefined;
        // The frame that checked the name has its own ApiError class.
        if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
          this.report(`Container ${name} not found.`);
        } else {
          console.warn(error);
          this.report(`Cannot inspect container ${name}.`);
        }
        return;
      }
    }
    this.#goTo(addressFor(wanted));
  }

  /** The workbench in this window has mounted, so a person can choose to enter it if tools are slow. */
  opened(window: Window): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place) return;
    place.isOpened = true;
    if (place === this.#wanted) this.#revealShow();
  }

  /** There is something to see in this window now. */
  ready(window: Window, report?: (message: string) => void): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place) return;
    if (report) place.report = report;
    place.isReady = true;
    if (place === this.#wanted) this.#show(place);
  }

  acceptFiles(window: Window, showFiles: (files: string) => void): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place) return;
    place.showFiles = showFiles;
    this.#passFiles();
  }

  #passFiles(): void {
    const { address, showFiles } = this.#wanted;
    if (this.#pendingFiles === undefined || !showFiles || address !== addressFor({})) return;
    const files = this.#pendingFiles;
    this.#pendingFiles = undefined;
    showFiles(files);
  }

  /** A direct project link starts the engine before the first workbench can report recovery errors. */
  report(message: string): void {
    if (this.#shown.report) this.#shown.report(message);
    else this.#pendingMessages.add(message);
  }

  shows(window: Window): boolean {
    return window === this.#shown.window;
  }

  /** Registers a cleanup to disable beforeunload confirmation before a reload of this tab. */
  onBeforeReload(window: Window, disarm: () => Promise<void>): void {
    this.#disarmClose.set(window, disarm);
  }

  /** Disables beforeunload confirmation in every workbench open in this tab. */
  async allowUnload(): Promise<void> {
    await Promise.race([
      Promise.allSettled([...this.#disarmClose.values()].map((disarm) => disarm())),
      new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
    ]);
  }

  /** Why there is nothing to see in this window yet. If it `hasFailed`, nothing comes until somebody does something. */
  tell(window: Window, text: string, hasFailed: boolean): void {
    if (this.#wanted.window === window) this.#changeNotice(text, hasFailed);
  }

  /** What this window was opened for is not there any more. */
  giveUp(window: Window, next: Wanted = {}): void {
    const place = this.#places.find((place) => place.window === window);
    if (!place) return;
    // Whoever looks at it goes to where its files are now, or to Cauldron itself, which can take a moment.
    delete place.address;
    if (place === this.#shown) return this.#goTo(addressFor(next));
    if (place === this.#wanted) this.#stay();
    this.#remove(place);
  }

  /** Nobody waits for another place any more. */
  #stay(): void {
    this.#pendingFiles = undefined;
    this.#wanted = this.#shown;
    this.#endNotice();
  }

  /** Return to the open workbench, including any folder selected there. */
  #bound(wanted: Wanted): Place | undefined {
    return this.#places.find(({ address, bound }) => {
      if (address === undefined || !bound) return false;
      if (wanted.environment) return bound.isEnvironment && bound.name === wanted.environment;
      return !!bound.container && bound.container === wanted.container;
    });
  }

  #goTo(address: string, files?: string): void {
    this.#checking = undefined;
    this.#pendingFiles = files;
    const wanted = wantedIn(address);
    const existing = (wanted && this.#bound(wanted)) ??
      this.#places.find((place) => place.address === address && (!wanted?.container || !place.bound));
    // Selecting the same pending frame again must not erase its failure or restart the wait.
    if (existing === this.#wanted && !existing.isReady) return;
    // One that nobody has seen yet has nothing to lose, and only costs memory.
    for (const place of this.#places.filter((place) => !place.isReady && place !== existing)) this.#remove(place);
    const place = existing ?? this.#add(address);
    this.#wanted = place;
    if (place.isReady) this.#show(place);
    else this.#sayWhatIsComing(place, address);
  }

  /** The window stays as it is until the other place is there, so somebody has to know that it comes. */
  #sayWhatIsComing(place: Place, address: string): void {
    this.#endNotice();
    const name = nameIn(address);
    const { document } = this.#shown.window;
    const notice = document.createElement('div');
    notice.className = 'place-notice';
    notice.role = 'status';
    const words = document.createElement('span');
    const buttons = [
      // An editor can have changes as soon as it is shown, even while tools load.
      ['Show', () => this.ready(place.window)],
      ['Try Again', () => (this.#remove(place), this.#goTo(place.address ?? address, this.#pendingFiles))],
      ['Open New Tab', () => {
        const next = this.#pendingFiles === undefined ? place.address ?? address : addressFor({ files: this.#pendingFiles });
        this.#cancel(place);
        open(whole(next), '_blank', 'noopener');
      }],
      ['Cancel', () => this.#cancel(place)],
    ] as const;
    const offers = buttons.map(([label, run]) => {
      const button = document.createElement('button');
      button.textContent = label;
      button.onclick = run;
      button.hidden = true;
      return button;
    });
    const [showButton, ...otherOffers] = offers;
    notice.append(words, ...offers);
    let isAsking = false;
    let isFailed = false;
    const updateShow = () => {
      showButton.hidden = !(isAsking && !isFailed && place.isOpened);
    };
    const say = (text: string, asks = false, failed = false) => {
      isAsking = asks;
      isFailed = failed;
      words.textContent = text;
      updateShow();
      for (const button of otherOffers) button.hidden = !asks;
    };
    const opening = `Opening ${name}…`;
    say(opening);
    const appear = setTimeout(() => {
      // There, it has the colors of VS Code.
      (document.querySelector('.monaco-workbench') ?? document.body).append(notice);
    }, NOTICE);
    let offer: ReturnType<typeof setTimeout>;
    const wait = () => {
      clearTimeout(offer);
      offer = setTimeout(() => say(opening, true), PATIENCE);
    };
    wait();
    this.#revealShow = updateShow;
    this.#changeNotice = (text, hasFailed) => {
      wait();
      if (!hasFailed) return say(text ? `${name} ${text}` : opening);
      clearTimeout(offer);
      say(`${name} cannot be opened: ${text}`, true, true);
    };
    this.#endNotice = () => {
      this.#changeNotice = () => {};
      this.#revealShow = () => {};
      clearTimeout(appear);
      clearTimeout(offer);
      notice.remove();
    };
  }

  #cancel(place: Place): void {
    this.#stay();
    this.#remove(place);
  }

  #add(address: string): Place {
    const frame = document.createElement('iframe');
    frame.className = 'place';
    frame.allow = 'clipboard-read; clipboard-write; fullscreen; local-network-access';
    frame.src = whole(address);
    // VS Code has the body for itself.
    document.documentElement.append(frame);
    const place: Place = { address, window: frame.contentWindow!, frame, isReady: false, isOpened: false, title: '' };
    this.#places.push(place);
    return place;
  }

  /** The page itself always stays, because the engine is in it. */
  #remove(place: Place): void {
    if (!place.frame) return;
    this.#disarmClose.delete(place.window);
    this.resume.unmount(place.window);
    this.#places = this.#places.filter((other) => other !== place);
    place.frame.remove();
  }

  #show(place: Place): void {
    this.#endNotice();
    if (place.report) {
      for (const message of this.#pendingMessages) place.report(message);
      this.#pendingMessages.clear();
    }
    if (place === this.#shown) return;
    const before = this.#shown;
    // What is in a hidden frame loses it. If the place that comes has already taken the keyboard, only its frame is left here.
    const active = before.window.document.activeElement;
    if (active !== place.frame) before.focused = active;
    place.focused ??= place.window.document.activeElement;
    this.#shown = place;
    for (const { frame } of this.#places) frame?.classList.toggle('shown', frame === place.frame);
    // Otherwise the keyboard would find a way behind the frame.
    document.body.inert = !!place.frame;
    if (place.address !== undefined && addressFor() !== place.address) {
      // Back should not lead to something that is not there any more.
      if (before.address === undefined) history.replaceState(null, '', whole(place.address));
      else history.pushState(null, '', whole(place.address));
    }
    if (place.frame && !place.title) this.#followTitle(place);
    this.#label();
    // VS Code gives itself the keyboard while it starts, although nobody sees it yet. Then `focus` does nothing, and
    // Chrome can still think that the page behind has it. The first letter would lead the keyboard there. So it goes
    // away first, and then really to the frame.
    window.focus();
    place.window.focus();
    // Each frame has a class HTMLElement of its own.
    (place.focused as HTMLElement | null | undefined)?.focus?.();
    this.dispatchEvent(new Event('change'));
    if (before.address === undefined) this.#remove(before);
  }

  /** VS Code changes the title of its own document, and only the page's is on the tab. */
  #followTitle(place: Place): void {
    const { document: its } = place.window;
    place.title = its.title;
    new MutationObserver(() => {
      if (its === document && its.title === this.#shown.title) return;
      place.title = its.title;
      this.#label();
    }).observe(its.head, { childList: true, subtree: true, characterData: true });
  }

  #label(): void {
    if (document.title !== this.#shown.title) document.title = this.#shown.title;
  }
}

/** The part of the address that says what to show, for the place that is there now or for another one. The rest stays, because it says how the page works. */
function addressFor(wanted?: Wanted, frameSearch?: string): string {
  const parameters = new URLSearchParams(frameSearch ?? location.search);
  // Only for a moment: see `takeFiles`.
  parameters.delete(FILES);
  if (wanted) {
    // A folder belongs to its frame, never to the next project or Home.
    if (frameSearch === undefined) parameters.delete('folder');
    for (const name of ['project', 'environment', 'container']) parameters.delete(name);
    if (wanted.files) parameters.set(FILES, wanted.files);
    const name = wanted.environment ?? wanted.container;
    if (name) for (const [key, value] of new URLSearchParams(addressOf({ name, isEnvironment: !!wanted.environment }))) parameters.set(key, value);
  }
  // Parameters without a value look as somebody has written them: `?stand-ins`.
  const text = parameters.toString().replace(/=(?=&|$)/g, '');
  return text && `?${text}`;
}

/**
 * What this tab was opened for: some files, in the window of Cauldron itself. After that, the tab is like any other,
 * and does not open them again with each reload.
 */
export function takeFiles(): string | undefined {
  const files = new URLSearchParams(location.search).get(FILES) ?? undefined;
  if (files !== undefined) history.replaceState(history.state, '', whole(addressFor()));
  return files;
}

/** What people call it. */
function nameIn(address: string): string {
  const parameters = new URLSearchParams(address);
  return parameters.get('project') ?? parameters.get('environment') ?? parameters.get('container') ?? 'Cauldron';
}

const whole = (address: string): string => `${location.pathname}${address}${location.hash}`;

/** A direct project link keeps Home in a sibling frame. The enclosing tab can predate this check. */
export function hasMountedHome(): boolean {
  if (parent.document.querySelector('.monaco-workbench')) return true;
  const home = new URL(whole(addressFor({})), location.href).href;
  return [...parent.document.querySelectorAll<HTMLIFrameElement>('iframe.place')].some(frame =>
    frame.contentWindow !== window && frame.src === home && frame.contentDocument?.URL === home &&
    frame.contentDocument.querySelector('.monaco-workbench'));
}

/** The tab around this page, if the page is in a frame of it. */
export function tabAround(): Tab | undefined {
  try {
    return parent === window ? undefined : (parent as Page).cauldronTab;
  } catch {
    // Another website has put this page into a frame.
    return undefined;
  }
}

/** For a page that is in no frame. */
export function newTab(resume: EditorResume): Tab {
  return ((window as Page).cauldronTab = new Tab(resume));
}
