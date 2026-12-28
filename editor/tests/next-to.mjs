// The tests of a working day, with VS Code's own Git or TypeScript in place of ours, as somebody has it who has installed
// an extension that needs it: NEXT_TO=vscode.git, or NEXT_TO=/path/to/NAME.vsix for one that asks for it by itself.
import { desktopExtensions } from './desktop.mjs';
import { until } from './harness.mjs';
import { make } from './made.mjs';

const { NEXT_TO } = process.env;
const pack = NEXT_TO && (NEXT_TO.endsWith('.vsix') ? NEXT_TO : make('asks', { activationEvents: ['*'] }, `exports.activate = () => require('vscode').extensions.getExtension('${NEXT_TO}')?.activate();`));
const store = pack && await desktopExtensions([pack]);

/** How long a change needs until it shows. VS Code's own waits a second, and after each look five more. */
export const SOON = pack ? 10_000 : 3000;
/** For openPage. */
export const options = store ? { args: store.args, prepare: store.prepare } : {};
export const close = () => store?.close();

/** An extension can open a view of its own when it has started, some time later. */
export async function showSourceControl(window) {
	if (store && !await window.page.evaluate(() => document.querySelector('.scm-view')?.checkVisibility())) await window.start('workbench.view.scm');
}

/** `container` is the one of the window. */
export async function installNextTo(home, window, container, hasPrograms = false) {
	if (!store) return;
	if (!hasPrograms) await store.addPrograms(home, container);
	await store.install(window, pack);
	await until('the question of the extension', async () => (await window.text('.notifications-toasts')).includes('Restart Extensions'), 90_000);
	await window.page.evaluate(() => [...document.querySelectorAll('.notifications-toasts .monaco-button')].find(({ textContent }) => textContent === 'Restart Extensions').click());
	await until("VS Code's own", async () => (await home.exec(container, 'ls ~/.cauldron')).includes('vscode-'), 60_000);
	await window.command('notifications.clearAll');
}
