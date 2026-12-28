import './suspend-overlay.css';

export type OverlayPhase = 'suspending' | 'suspended' | 'resuming';

type PagePhase = OverlayPhase | 'stopped' | 'starting' | 'unavailable';

export interface SuspendedOverlayState {
  phase: PagePhase;
  error?: string;
}

export interface SuspendedOverlayOptions {
  onResume(): void;
  doc?: Document;
  targets?: () => readonly HTMLElement[];
}

interface SavedSelection {
  element: HTMLElement;
  start?: number | null;
  end?: number | null;
  direction?: 'forward' | 'backward' | 'none' | null;
  inner?: SavedSelection;
}

const PHASE_LABELS: Record<PagePhase, string> = {
  stopped: 'Stopped',
  starting: 'Starting',
  unavailable: 'Unavailable',
  suspending: 'Suspending',
  suspended: 'Suspended',
  resuming: 'Resuming',
};

const WORKBENCH_THEME_TOKENS: readonly [string, readonly string[]][] = [
  ['--cauldron-overlay-bg', ['--vscode-editorWidget-background', '--vscode-editor-background']],
  ['--cauldron-overlay-fg', ['--vscode-editorWidget-foreground', '--vscode-foreground']],
  ['--cauldron-overlay-border', ['--vscode-editorWidget-border', '--vscode-widget-border']],
  ['--cauldron-overlay-button-bg', ['--vscode-button-background']],
  ['--cauldron-overlay-button-fg', ['--vscode-button-foreground']],
  ['--cauldron-overlay-button-hover', ['--vscode-button-hoverBackground']],
  ['--cauldron-overlay-focus', ['--vscode-focusBorder']],
  ['--cauldron-overlay-error', ['--vscode-errorForeground']],
];

let overlaySeq = 0;

function isFocusableElement(element: Element | null): element is HTMLElement {
  return Boolean(element && element.nodeType === 1 && typeof (element as HTMLElement).focus === 'function');
}

function isIframeElement(element: Element): element is HTMLIFrameElement {
  return element.tagName === 'IFRAME';
}

function supportsSelectionRange(element: Element | null): element is HTMLInputElement | HTMLTextAreaElement {
  if (!element) return false;
  if (element.tagName === 'TEXTAREA') return true;
  if (element.tagName === 'INPUT') {
    return ['text', 'search', 'url', 'tel', 'password'].includes((element as HTMLInputElement).type);
  }
  return false;
}

function captureFocus(doc: Document): SavedSelection | undefined {
  const active = doc.activeElement;
  if (!isFocusableElement(active) || active === doc.body || active === doc.documentElement) {
    return undefined;
  }
  const saved: SavedSelection = { element: active };
  if (supportsSelectionRange(active)) {
    try {
      saved.start = active.selectionStart;
      saved.end = active.selectionEnd;
      saved.direction = active.selectionDirection;
    } catch {
      // Some input types throw on selectionStart access.
    }
  } else if (isIframeElement(active)) {
    try {
      const innerDoc = active.contentDocument;
      if (innerDoc) saved.inner = captureFocus(innerDoc);
    } catch {
      // Cross-origin iframe: restore focus to the iframe element itself.
    }
  }
  return saved;
}

function restoreFocus(saved: SavedSelection | undefined): void {
  if (!saved) return;
  if (saved.element.isConnected) {
    if (isIframeElement(saved.element)) {
      try {
        saved.element.contentWindow?.focus();
      } catch {
        // Ignore cross-origin window focus restrictions.
      }
    }
    try {
      saved.element.focus({ preventScroll: true });
    } catch {
      saved.element.focus();
    }
    if (supportsSelectionRange(saved.element) && typeof saved.start === 'number' && typeof saved.end === 'number') {
      try {
        saved.element.setSelectionRange(saved.start, saved.end, saved.direction ?? undefined);
      } catch {
        // Ignore if element became read-only or disconnected.
      }
    }
  }
  if (saved.inner) restoreFocus(saved.inner);
}

function focusActiveSurface(doc: Document, active: HTMLElement | undefined): void {
  if (!active || !active.isConnected) return;
  if (isIframeElement(active)) {
    try {
      active.contentWindow?.focus();
    } catch {
      // Cross-origin frame: focus iframe element only.
    }
    try {
      active.focus({ preventScroll: true });
    } catch {
      active.focus();
    }
    try {
      const innerDoc = active.contentDocument;
      const innerTarget =
        (isFocusableElement(innerDoc?.activeElement ?? null) &&
        innerDoc?.activeElement !== innerDoc?.body &&
        innerDoc?.activeElement !== innerDoc?.documentElement
          ? innerDoc?.activeElement
          : innerDoc?.querySelector<HTMLElement>(
              'textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"]), button:not([disabled])',
            )) ??
        innerDoc?.querySelector<HTMLElement>('.monaco-workbench') ??
        innerDoc?.body;
      if (isFocusableElement(innerTarget ?? null)) {
        (innerTarget as HTMLElement).focus({ preventScroll: true });
      }
    } catch {
      // Ignore cross-origin contentDocument errors.
    }
    return;
  }

  doc.defaultView?.focus();
  const target =
    active.querySelector<HTMLElement>(
      '.monaco-workbench [tabindex]:not([tabindex="-1"]), .monaco-workbench, button:not([disabled]), input:not([disabled]), textarea:not([disabled])',
    ) ?? active;
  if (isFocusableElement(target)) {
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }
}

function findActiveSurface(doc: Document): HTMLElement | undefined {
  const shownFrame = doc.querySelector<HTMLIFrameElement>('iframe.place.shown');
  if (shownFrame) return shownFrame;
  return doc.body ?? undefined;
}

function findThemeHost(doc: Document): HTMLElement | undefined {
  const shownFrame = doc.querySelector<HTMLIFrameElement>('iframe.place.shown');
  if (shownFrame) {
    try {
      const inner = shownFrame.contentDocument?.querySelector<HTMLElement>('.monaco-workbench');
      if (inner) return inner;
      if (shownFrame.contentDocument?.body) return shownFrame.contentDocument.body;
    } catch {
      // Cross-origin frame: fall back below.
    }
  }

  const direct = doc.querySelector<HTMLElement>('.monaco-workbench');
  if (direct) return direct;
  return doc.body ?? doc.documentElement;
}

// The dialog sits outside the workbench and cannot inherit its theme.
export function syncOverlayTheme(
  dialog: HTMLDialogElement,
  doc: Document,
  options?: { syncBackdrop?: boolean },
): void {
  const host = findThemeHost(doc);
  const win = host?.ownerDocument.defaultView ?? doc.defaultView;
  if (!host || !win) return;

  const isDark =
    host.classList.contains('vs-dark') ||
    host.classList.contains('hc-black') ||
    host.ownerDocument.body?.dataset.vscodeThemeKind === 'vscode-dark' ||
    host.ownerDocument.body?.dataset.vscodeThemeKind === 'vscode-high-contrast';
  const isLight =
    host.classList.contains('vs') ||
    host.classList.contains('hc-light') ||
    host.ownerDocument.body?.dataset.vscodeThemeKind === 'vscode-light' ||
    host.ownerDocument.body?.dataset.vscodeThemeKind === 'vscode-high-contrast-light';

  if (isDark) dialog.dataset.theme = 'dark';
  else if (isLight) dialog.dataset.theme = 'light';
  else delete dialog.dataset.theme;

  const style = win.getComputedStyle(host);
  for (const [targetVar, candidates] of WORKBENCH_THEME_TOKENS) {
    let resolved = '';
    for (const name of candidates) {
      const value = style.getPropertyValue(name).trim();
      if (value) {
        resolved = value;
        break;
      }
    }
    if (resolved) dialog.style.setProperty(targetVar, resolved);
    else dialog.style.removeProperty(targetVar);
  }

  if (options?.syncBackdrop) {
    const editorBg = style.getPropertyValue('--vscode-editor-background').trim();
    const prefersDark = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)')?.matches === true;
    const backdrop = editorBg || (isDark ? '#1f1f1f' : isLight ? '#ffffff' : prefersDark ? '#1f1f1f' : '#ffffff');
    doc.documentElement.style.setProperty('--cauldron-suspended-backdrop', backdrop);
    doc.documentElement.dataset.cauldronBackdrop = 'true';
  }
}

export class SuspendedOverlay {
  readonly #doc: Document;
  readonly #onResume: () => void;
  readonly #targets?: () => readonly HTMLElement[];

  #dialog?: HTMLDialogElement;
  #title?: HTMLHeadingElement;
  #error?: HTMLParagraphElement;
  #resumeButton?: HTMLButtonElement;
  #liveRegion?: HTMLDivElement;
  #unwatchScheme?: () => void;
  #rootObserver?: MutationObserver;
  #siblingObserver?: MutationObserver;
  #observedSiblings = new Set<HTMLElement>();

  #phase?: PagePhase;
  #seenSiblings = new Set<HTMLElement>();
  #markedInert = new Set<HTMLElement>();
  #dimmed = new Set<HTMLElement>();
  #obscured = new Set<HTMLElement>();
  #initialActiveSurface?: HTMLElement;
  #currentActiveSurface?: HTMLElement;
  #surfaceChangedDuringSuspend = false;
  #syncingLock = false;
  #savedFocus?: SavedSelection;

  constructor(options: SuspendedOverlayOptions) {
    this.#doc = options.doc ?? document;
    this.#onResume = options.onResume;
    this.#targets = options.targets;
  }

  get isOpen(): boolean {
    return Boolean(this.#dialog?.open);
  }

  get phase(): PagePhase | undefined {
    return this.#phase;
  }

  show(state: SuspendedOverlayState, options?: { progressOnly?: boolean }): void {
    const isOpening = !this.#dialog || !this.#dialog.isConnected;
    const syncBackdrop = !this.#targets;
    if (isOpening) {
      this.#savedFocus = captureFocus(this.#doc);
      this.#surfaceChangedDuringSuspend = false;
      this.#mount();
      syncOverlayTheme(this.#dialog!, this.#doc, { syncBackdrop });
      this.#applyBackgroundLock();
      this.#dialog!.showModal();
    } else {
      syncOverlayTheme(this.#dialog!, this.#doc, { syncBackdrop });
    }

    const phaseChanged = this.#phase !== state.phase;
    this.#phase = state.phase;
    const label = PHASE_LABELS[state.phase];

    this.#title!.textContent = label;
    if (phaseChanged) {
      this.#liveRegion!.textContent = '';
      this.#liveRegion!.textContent = label;
    }

    const canResume = state.phase === 'suspended' || state.phase === 'stopped' || state.phase === 'unavailable';
    this.#resumeButton!.textContent = state.phase === 'stopped' || state.phase === 'starting' ? 'Start'
      : state.phase === 'unavailable' ? 'Try Again' : 'Resume';
    this.#resumeButton!.disabled = !canResume;

    // File providers can reconnect while the dialog is open. Keep its error and focus during progress updates.
    if (!isOpening && options?.progressOnly) return;
    if (state.error) {
      this.#error!.textContent = state.error;
      this.#error!.hidden = false;
    } else {
      this.#error!.textContent = '';
      this.#error!.hidden = true;
    }

    this.#focusModalControl(isOpening);
  }

  close(): void {
    if (!this.#dialog) return;
    const saved = this.#savedFocus;
    const surfaceChanged = this.#surfaceChangedDuringSuspend;
    this.#savedFocus = undefined;
    this.#phase = undefined;
    this.#surfaceChangedDuringSuspend = false;

    this.#unwatchScheme?.();
    this.#unwatchScheme = undefined;
    this.#stopSiblingWatch();
    this.#releaseBackgroundLock(surfaceChanged);

    const dialog = this.#dialog;
    const focusWasInOverlay =
      this.#doc.activeElement === dialog ||
      dialog.contains(this.#doc.activeElement) ||
      this.#doc.activeElement === this.#doc.body ||
      this.#doc.activeElement === this.#doc.documentElement ||
      this.#doc.activeElement === null;

    this.#dialog = undefined;
    this.#title = undefined;
    this.#error = undefined;
    this.#resumeButton = undefined;
    this.#liveRegion = undefined;

    if (dialog.open) dialog.close();
    dialog.remove();

    const focusAfterClose = this.#doc.activeElement;
    const hasDeliberateFocus =
      !focusWasInOverlay ||
      (focusAfterClose !== null &&
        focusAfterClose !== this.#doc.body &&
        focusAfterClose !== this.#doc.documentElement &&
        focusAfterClose !== saved?.element);

    // After navigation, the saved caret may belong to a hidden frame. Preserve any new focus target.
    if (!hasDeliberateFocus) {
      if (surfaceChanged) {
        focusActiveSurface(this.#doc, findActiveSurface(this.#doc));
      } else {
        restoreFocus(saved);
      }
    }
  }

  #focusModalControl(force = false): void {
    if (!this.#dialog || !this.#resumeButton) return;
    if (!this.#resumeButton.disabled) {
      this.#doc.defaultView?.focus();
      this.#resumeButton.focus();
    } else if (force || this.#doc.activeElement !== this.#dialog) {
      this.#doc.defaultView?.focus();
      this.#dialog.focus();
    }
  }

  #mount(): void {
    const doc = this.#doc;
    const id = ++overlaySeq;
    const titleId = `cauldron-suspended-title-${id}`;

    const dialog = doc.createElement('dialog');
    dialog.className = 'cauldron-suspended-overlay';
    dialog.tabIndex = -1;
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', titleId);
    dialog.setAttribute('closedby', 'none');

    const patch = doc.createElement('div');
    patch.className = 'cauldron-suspended-patch';

    const title = doc.createElement('h2');
    title.id = titleId;
    title.className = 'cauldron-suspended-title';

    const error = doc.createElement('p');
    error.className = 'cauldron-suspended-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const resumeButton = doc.createElement('button');
    resumeButton.type = 'button';
    resumeButton.className = 'cauldron-suspended-resume';
    resumeButton.textContent = 'Resume';
    resumeButton.addEventListener('click', () => {
      if (!resumeButton.disabled) this.#onResume();
    });

    const liveRegion = doc.createElement('div');
    liveRegion.className = 'cauldron-suspended-sr-only';
    liveRegion.setAttribute('aria-live', 'assertive');
    liveRegion.setAttribute('aria-atomic', 'true');

    patch.append(title, error, resumeButton, liveRegion);
    dialog.append(patch);

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
    });

    // Do not let workbench shortcuts run from inside the dialog.
    dialog.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === 'Tab') {
        event.preventDefault();
        if (!resumeButton.disabled) resumeButton.focus();
        else dialog.focus();
      }
    });

    // Prevent Chromium backdrop clicks from clearing Blink's underlying editing selection.
    const preserveBackdropSelection = (event: MouseEvent) => {
      if (event.target === dialog) {
        event.preventDefault();
        if (!resumeButton.disabled) resumeButton.focus();
        else dialog.focus();
      }
    };
    dialog.addEventListener('mousedown', preserveBackdropSelection);
    dialog.addEventListener('pointerdown', preserveBackdropSelection);

    // Project frames are siblings of body. Mount outside both so either can become inert.
    doc.documentElement.append(dialog);

    const mql = doc.defaultView?.matchMedia?.('(prefers-color-scheme: dark)');
    if (mql?.addEventListener) {
      const onSchemeChange = () => {
        if (this.#dialog?.open) {
          syncOverlayTheme(this.#dialog, this.#doc, { syncBackdrop: !this.#targets });
        }
      };
      mql.addEventListener('change', onSchemeChange);
      this.#unwatchScheme = () => mql.removeEventListener('change', onSchemeChange);
    }

    this.#dialog = dialog;
    this.#title = title;
    this.#error = error;
    this.#resumeButton = resumeButton;
    this.#liveRegion = liveRegion;
  }

  #getDocumentSiblings(): HTMLElement[] {
    return Array.from(this.#doc.documentElement.children).filter(
      (el): el is HTMLElement => isFocusableElement(el) && el !== this.#dialog && el.tagName !== 'HEAD',
    );
  }

  #applyBackgroundLock(): void {
    const doc = this.#doc;
    doc.documentElement.dataset.cauldronSuspended = 'true';
    this.#seenSiblings.clear();
    this.#markedInert.clear();
    this.#dimmed.clear();
    this.#obscured.clear();

    if (this.#targets) {
      for (const el of this.#targets()) {
        this.#seenSiblings.add(el);
        if (!el.inert) {
          el.inert = true;
          this.#markedInert.add(el);
        }
        if (!el.classList.contains('cauldron-suspended-dimmed')) {
          el.classList.add('cauldron-suspended-dimmed');
          this.#dimmed.add(el);
        }
      }
      return;
    }

    this.#initialActiveSurface = findActiveSurface(doc);
    this.#currentActiveSurface = this.#initialActiveSurface;
    this.#syncWorkbenchSiblings(true);
    // History navigation or a late project load can switch frames and reset body.inert.
    this.#startSiblingWatch();
  }

  // Inactive siblings would show through the dimmed workbench and could still take focus.
  #syncWorkbenchSiblings(isInitial: boolean): void {
    if (this.#syncingLock || !this.#dialog) return;
    this.#syncingLock = true;
    try {
      const doc = this.#doc;
      const active = findActiveSurface(doc);
      const siblings = this.#getDocumentSiblings();

      for (const el of siblings) {
        const firstSeen = !this.#seenSiblings.has(el);
        if (firstSeen) {
          this.#seenSiblings.add(el);
          // Even a frame added during Suspend may already be inert for another reason.
          if (!el.inert) {
            this.#markedInert.add(el);
          }
        }
        if (!el.inert) {
          el.inert = true;
        }
        if (el === active) {
          if (el.classList.contains('cauldron-suspended-obscured')) {
            el.classList.remove('cauldron-suspended-obscured');
            this.#obscured.delete(el);
          }
          if (!el.classList.contains('cauldron-suspended-dimmed')) {
            el.classList.add('cauldron-suspended-dimmed');
            this.#dimmed.add(el);
          }
        } else {
          if (el.classList.contains('cauldron-suspended-dimmed')) {
            el.classList.remove('cauldron-suspended-dimmed');
            this.#dimmed.delete(el);
          }
          if (!el.classList.contains('cauldron-suspended-obscured')) {
            el.classList.add('cauldron-suspended-obscured');
            this.#obscured.add(el);
          }
        }
      }

      if (!isInitial) {
        if (active !== this.#currentActiveSurface) {
          this.#currentActiveSurface = active;
          if (active !== this.#initialActiveSurface) {
            this.#surfaceChangedDuringSuspend = true;
          }
        }
        syncOverlayTheme(this.#dialog, doc, { syncBackdrop: true });
        this.#observeSiblings(siblings);
        if (this.#dialog.open) {
          this.#focusModalControl(false);
        }
      }
    } finally {
      this.#syncingLock = false;
    }
  }

  #observeSiblings(siblings: readonly HTMLElement[]): void {
    if (!this.#siblingObserver) return;
    for (const el of siblings) {
      if (!this.#observedSiblings.has(el)) {
        this.#observedSiblings.add(el);
        this.#siblingObserver.observe(el, { attributes: true, attributeFilter: ['class', 'inert'] });
      }
    }
  }

  #startSiblingWatch(): void {
    if (typeof MutationObserver === 'undefined') return;
    const onMutation = () => {
      if (this.#syncingLock || !this.#dialog) return;
      this.#syncWorkbenchSiblings(false);
    };
    this.#siblingObserver = new MutationObserver(onMutation);
    this.#rootObserver = new MutationObserver(onMutation);
    this.#rootObserver.observe(this.#doc.documentElement, { childList: true });
    this.#observeSiblings(this.#getDocumentSiblings());
  }

  #stopSiblingWatch(): void {
    this.#rootObserver?.disconnect();
    this.#rootObserver = undefined;
    this.#siblingObserver?.disconnect();
    this.#siblingObserver = undefined;
    this.#observedSiblings.clear();
  }

  #releaseBackgroundLock(surfaceChanged: boolean): void {
    const doc = this.#doc;
    delete doc.documentElement.dataset.cauldronSuspended;
    delete doc.documentElement.dataset.cauldronBackdrop;
    doc.documentElement.style.removeProperty('--cauldron-suspended-backdrop');

    if (this.#targets || !surfaceChanged) {
      for (const el of this.#markedInert) {
        el.inert = false;
      }
    } else {
      // After navigation, tab.ts requires an inert body only while a project frame is shown.
      const hasShownFrame = Boolean(doc.querySelector('iframe.place.shown'));
      for (const el of this.#getDocumentSiblings()) {
        if (el === doc.body) {
          el.inert = hasShownFrame;
        } else if (this.#markedInert.has(el)) {
          el.inert = false;
        }
      }
    }

    for (const el of this.#dimmed) {
      el.classList.remove('cauldron-suspended-dimmed');
    }
    for (const el of this.#obscured) {
      el.classList.remove('cauldron-suspended-obscured');
    }
    this.#seenSiblings.clear();
    this.#markedInert.clear();
    this.#dimmed.clear();
    this.#obscured.clear();
    this.#initialActiveSurface = undefined;
    this.#currentActiveSurface = undefined;
  }
}
