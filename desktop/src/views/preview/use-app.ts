// An app in a frame, and what it says about itself.

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { localPort } from '../../../../machine/src/preview-address.ts';
import { PreviewView, type PreviewState } from '../../../../preview/view.ts';
import { useHost } from '../../host/host.ts';

/** Pages say who they are when they have loaded. Pictures and other files do not. */
const PATIENCE = 400;

export interface App {
  frame: RefObject<HTMLIFrameElement | null>;
  now: PreviewState;
  isLoading: boolean;
  /** There is nothing to see yet. */
  isBlank: boolean;
  open(address: string): void;
  go(action: 'reload' | 'back' | 'forward'): void;
}

/**
 * `runOf` names what answers at a port now, and changes when that starts again. Undefined if there is
 * nothing. The page in the frame then always comes from a program that runs, and not from an older one.
 */
export function useApp(first: string, runOf: (port: number) => string | undefined): App {
  const { home } = useHost();
  const frame = useRef<HTMLIFrameElement>(null);
  const [now, setNow] = useState<PreviewState>({ address: first, title: '', canGoBack: false, canGoForward: false });
  const [isLoading, setLoading] = useState(false);
  const [isBlank, setBlank] = useState(true);
  const inner = useRef<PreviewView>(null);
  /** Where the page in the frame comes from. */
  const origin = useRef<string>(undefined);
  const source = (address: string) => {
    const port = localPort(address) ?? 0;
    const run = runOf(port);
    return run && `${port} ${run}`;
  };
  const sourceNow = useRef(source);
  sourceNow.current = source;

  const show = useCallback((address: string) => {
    origin.current = sourceNow.current(address);
    if (!origin.current) return;
    setLoading(true);
    if (inner.current) inner.current.open(address);
    else frame.current!.src = address;
  }, []);

  useEffect(() => {
    const element = frame.current!;
    let timer: ReturnType<typeof setTimeout>;
    const arrived = () => {
      clearTimeout(timer);
      setLoading(false);
      setBlank(false);
    };
    const loaded = () => {
      timer = setTimeout(() => {
        // The title is still the one of the page before.
        setNow((now) => ({ ...now, title: '' }));
        arrived();
      }, PATIENCE);
    };
    element.addEventListener('load', loaded);
    if (home) {
      inner.current = new PreviewView(element, {
        home,
        onChange(state) {
          // A link can lead to another port.
          origin.current = sourceNow.current(state.address);
          setNow(state);
          arrived();
        },
        // As if this view had the keyboard. The editor listens to it.
        onKey: ({ shiftKey, metaKey }) => window.dispatchEvent(new KeyboardEvent('keydown', { key: shiftKey ? 'P' : 'p', code: 'KeyP', keyCode: 80, shiftKey, metaKey, ctrlKey: !metaKey, cancelable: true })),
      });
    } else {
      // The page around it is isolated. It only takes frames that agree to that, or have no cookies.
      element.setAttribute('credentialless', '');
    }
    return () => {
      clearTimeout(timer);
      element.removeEventListener('load', loaded);
      inner.current?.close();
      inner.current = null;
    };
  }, [home]);

  const wanted = source(now.address);
  useEffect(() => {
    if (!wanted) {
      setBlank(true);
      // The same port can come back without a new start of its container.
      origin.current = undefined;
    } else if (wanted !== origin.current) show(now.address);
    // The address alone does not matter here: `open` has taken care of it, or the app itself went there.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, show]);

  return {
    frame,
    now,
    // A late load event can arrive after the port has closed.
    isLoading: !!wanted && isLoading,
    isBlank: !wanted || isBlank,
    open(address) {
      setNow((now) => ({ ...now, address, title: '' }));
      show(address);
    },
    go(action) {
      if (!inner.current) return show(now.address);
      setLoading(true);
      inner.current.go(action);
    },
  };
}
