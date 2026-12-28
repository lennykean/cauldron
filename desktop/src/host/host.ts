import type { Channel } from '@cauldron/api-client';
import { createContext, useContext } from 'react';
import { PreviewAddresses } from '../../../machine/src/preview-address.ts';
import type { Action, FromView, Questions, Shown, ToView } from '../protocol.ts';

/** The place where a view runs, as the view sees it. */
export interface Host {
  /** Leads to the engine. */
  channel: Channel;
  /** The origin of the page with the machine, as in `ToView`. Known when there is something to show. */
  home: string | null | undefined;
  /** Starts cauldron-bridge for this page, as in `ToView`. */
  bridgeCommand: string | undefined;
  /** The home editor can open Cauldron's own shell. */
  canOpenTerminal?: boolean;
  /** The editor has a fresh Cauldron terminal for commands that run immediately. */
  canStartInTerminal?: boolean;
  /** The project that the window works in, as `environment` in `ToView`. */
  place: string | undefined;
  /** What to show. Calls again when that changes. */
  onShow(listener: (shown: Shown, state: unknown) => void): void;
  do(action: Action): void;
  /** Undefined if the editor cannot find out. */
  ask<Name extends keyof Questions>(question: Name, about: Questions[Name]['with']): Promise<Questions[Name]['answer'] | undefined>;
  remember(state: unknown): void;
  title(title: string): void;
}

/** Makes a host out of a way to send messages, and one to receive them. */
export function hostThrough(post: (message: FromView) => void, listen: (receive: (message: ToView) => void) => void): Host {
  let show = (_shown: Shown, _state: unknown) => {};
  const asked = new Map<number, (answer: unknown) => void>();
  let last = 0;
  const channel: Channel = { send: (message) => post({ type: 'engine', message }), close: () => {}, onMessage: () => {}, onClose: () => {} };
  // A browser finds a published port at another address than the app is told.
  const inBrowser = (address: string) => (host.home && new PreviewAddresses(host.home).toPreview(address)) || address;
  const host: Host = {
    channel,
    home: undefined,
    bridgeCommand: undefined,
    place: undefined,
    onShow(listener) {
      show = listener;
      post({ type: 'ready' });
    },
    do(action) {
      if (action.action === 'browse' && !action.onPc) post({ type: 'do', ...action, address: inBrowser(action.address) });
      // What somebody has started here can take a while, and nobody waits for it. A tab that opens then must not take
      // the keyboard from the file that they write in meanwhile.
      else if (action.action === 'open' && !document.hasFocus()) post({ type: 'do', ...action, keepsFocus: true });
      else post({ type: 'do', ...action });
    },
    ask: (question, about) =>
      new Promise((resolve) => {
        asked.set(++last, resolve as (answer: unknown) => void);
        post({ type: 'ask', id: last, question, with: about } as FromView);
      }),
    remember: (state) => post({ type: 'remember', state }),
    title: (title) => post({ type: 'title', title }),
  };
  listen((message) => {
    if (message.type === 'engine') channel.onMessage(message.message);
    if (message.type === 'answer') {
      asked.get(message.id)?.(message.answer);
      asked.delete(message.id);
    }
    if (message.type !== 'show') return;
    host.home = message.home;
    host.bridgeCommand = message.bridgeCommand;
    host.canOpenTerminal = message.canOpenTerminal;
    host.canStartInTerminal = message.canStartInTerminal;
    host.place = message.environment;
    show(message, message.state);
  });
  return host;
}

export const HostContext = createContext<Host | undefined>(undefined);

export function useHost(): Host {
  const host = useContext(HostContext);
  if (!host) throw new Error('This component needs a host');
  return host;
}
