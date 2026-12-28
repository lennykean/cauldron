// Messages between the parts of a preview in the browser. Only types.
// machine/src/preview-messages.ts has those between the service worker and the machine.

/** From a page to the service worker. */
export type ToWorker =
  | {
      /** Opens a WebSocket. A MessagePort for it comes along. */
      type: 'socket';
      address: string;
      /** The published port that the address leads to. */
      port: number;
      protocols: string[];
      /** The page holds this lock for as long as it wants the WebSocket. The browser releases it when the page is gone, for whatever reason. */
      lock: string;
    }
  /** The page sends a form now. */
  | { type: 'form' }
  /** The page loads itself again, and this is who had sent the user to it. The answer comes on a MessagePort. */
  | { type: 'visit'; referrer: string; sender: string; click: string };

/** From the service worker to its pages. */
export type ToPage =
  | { type: 'ports'; ports: number[] }
  /** The page may not have an answer from another port. This is for its console. */
  | { type: 'blocked'; message: string };

/** From the service worker to the hidden frame. */
export type ToFrame =
  /** Lead this to the machine, and hold the lock from now on. A MessagePort comes along. */
  | { type: 'connect'; lock: string }
  /** Say something on the MessagePort that comes along as soon as nobody has the lock any more. */
  | { type: 'watch'; lock: string }
  /** Put these into the browser, and say on the MessagePort when it is done. */
  | { type: 'cookies'; cookies: string[] };

/** From the hidden frame to the page with the machine. */
export type FromFrame =
  /** The service worker is installed. */
  | { type: 'cauldron-preview-ready' }
  /** The service worker wants to reach the machine. A MessagePort for it comes along. */
  | { type: 'cauldron-preview-connect' };

/** From an app's page to whoever shows it in a frame. */
export interface FromApp {
  type: 'cauldron-preview';
  /** As the app knows it, such as `http://localhost:8080/login`. */
  address: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  /** When the browser began to load the page, in milliseconds since 1970. */
  began: number;
}

/** From the page that prepares a preview to whoever shows it in a frame: it is ready, and loads its address again now. */
export interface AgainFromApp {
  type: 'cauldron-preview-again';
  began: number;
}

/** Somebody wants the search for files, or for commands, while the app has the keyboard. */
export interface KeyFromApp {
  type: 'cauldron-preview-key';
  shiftKey: boolean;
  /** Cmd, and otherwise Ctrl. */
  metaKey: boolean;
}

/** From whoever shows an app in a frame to the app's page. */
export type ToApp =
  | { type: 'cauldron-preview-do'; action: 'reload' | 'back' | 'forward' }
  | { type: 'cauldron-preview-do'; action: 'open'; address: string };
