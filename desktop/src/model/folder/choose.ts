// The browser asks somebody for something on this PC. It only does that during a click.

import { chosenFolder, type PcFolder } from './folder.ts';

/** Undefined if somebody has changed their mind. */
export const askForFile = async (accept = ''): Promise<File | undefined> => (await ask((input) => (input.accept = accept)))[0];

/** An empty folder looks the same as none. */
export const askForFolder = async (): Promise<PcFolder | undefined> => chosenFolder(await ask((input) => (input.webkitdirectory = true)));

function ask(prepare: (input: HTMLInputElement) => void): Promise<File[]> {
  const input = document.createElement('input');
  input.type = 'file';
  prepare(input);
  return new Promise((resolve) => {
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}
