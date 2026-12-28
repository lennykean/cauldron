// Which container a terminal is in. VS Code only knows paths of shells, so an address looks like one: an extension
// uses it as `shellPath` in `vscode.window.createTerminal`.

/** Engine terminal label for an ordinary project shell, distinct from an Agent panel session. */
export const PROJECT_SHELL = 'cauldron.shell';

/** The container of the window. */
export const HERE = 'here';
/** Cauldron's own terminal. */
export const OWN = 'cauldron';
/** Before the ID of a container: its main program, and not a new one. */
export const MAIN = 'main-';

/**
 * A repository can also name a shell, in its settings, its tasks and what it starts for the debugger. It only gets the
 * container of the window. So the address of every other place begins with the key of the page, and nobody can guess it.
 */
let key = '';
export const useKey = (value: string): void => void (key = value);
export const placeIn = (container: string, key: string): string => (container === HERE ? HERE : `${key}:${container}`);

/** The shell of a container, or another program there. `shellArgs` are for it. */
export const shellOf = (container: string, command?: string): string => `profile:${placeIn(container, key)}${command ? `/${command}` : ''}`;

/** The program that the container was made for, as with `docker attach`. */
export const mainOf = (container: string): string => shellOf(`${MAIN}${container}`);
