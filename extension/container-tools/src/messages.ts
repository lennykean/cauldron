// Messages in the corner of the editor.

import * as vscode from 'vscode';

/**
 * VS Code makes a link of `[text](command:…)` in the message of an extension, and a click on it could do
 * anything. Errors repeat what is in an image, such as the name of its program, and that has to stay text.
 */
export const withoutLinks = (text: string): string => text.replaceAll('](', '] (');

/** Takes a message away that is not true any more. Without our own editor, it stays until somebody closes it. */
export const closeMessage = (text: string): void => void vscode.commands.executeCommand('_editor.closeMessage', withoutLinks(text)).then(undefined, () => {});

// Nobody waits for the user to close them.
export const showError = (text: string): void => void vscode.window.showErrorMessage(withoutLinks(text));
export const showInfo = (text: string): void => void vscode.window.showInformationMessage(withoutLinks(text));
