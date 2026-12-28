// What the page with everything in a file, its worker and its service worker say to each other.

/** The engine's folder. See `options` in main.ts. */
export const FOLDER = 'cauldron';
/** The folder for what comes from a file. It is next to the engine's. */
export const COMING = 'coming';
/** In that folder: somebody has decided to replace what was there before, and it is not done yet. */
export const REPLACING = 'replacing';
/** The same: what was in the engine's folder is gone, so what is there now has come from this one. */
export const EMPTIED = 'emptied';

/** What a file says about itself, at its beginning. */
export interface About {
  version: 1;
  made: string;
  files: number;
  bytes: number;
}

export type ToWorker =
  | { type: 'save'; localStorage: Record<string, string> }
  | { type: 'read'; file: File }
  | { type: 'replace'; editorCleanups: Record<string, string> }
  /** Cancels a backup that has not been confirmed. */
  | { type: 'forget' }
  /** Commits the restore once the page has also restored local storage. */
  | { type: 'finish' };

export type FromWorker =
  | { type: 'progress'; part: number }
  | { type: 'stream'; stream: ReadableStream<Uint8Array>; about: About }
  | { type: 'read'; about: About }
  | { type: 'editor-busy' }
  | { type: 'replaced'; localStorage: Record<string, string>; about: About }
  | { type: 'forgotten' }
  | { type: 'problem'; text: string };

/** To the service worker. It answers when the address leads to the stream, and again at the end. */
export interface Download {
  name: string;
  address: string;
  stream: ReadableStream<Uint8Array>;
  /** Pages open before this was added take any new message for success. */
  reportErrors?: true;
}
export type AboutDownload = 'ready' | 'done' | 'cancelled' | { type: 'problem'; text: string };
