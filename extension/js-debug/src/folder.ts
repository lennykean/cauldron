/**
 * Where js-debug finds its own files, as if it had been installed in the container. Only `bootloader.js` is really
 * there, because programs load it.
 */
export const FOLDER = '/opt/cauldron/debug/js';

/** What it can debug here. Nothing in the page can start a browser or a second VS Code, which are its other types. */
export const isType = (type: string): boolean => /^(pwa-)?node(-terminal)?$/.test(type);
