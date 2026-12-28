// Opens the editor with the demo container: files in memory, and a shell that only knows a few commands.
import { openEditor } from './editor/open-editor.js';

const here = new URL('.', location.href).href;

// One end of the channel goes to the demo extension. In the product, the containers are at the other end.
function connect() {
	const { port1, port2 } = new MessageChannel();
	port1.onmessage = ({ data }) => data?.type === 'ping' && port1.postMessage({ type: 'pong', from: location.origin });
	return port2;
}

// `editor` is for the tests.
globalThis.editor = await openEditor({
	location: `${here}editor/`,
	folder: { uri: 'memfs:/project' },
	extensions: [{ id: 'cauldron.demo-container', location: `${here}demo-container`, connect }],
	// The extension brings the terminal. VS Code thinks that a window without `terminals` runs on the system of the browser.
	settings: Object.fromEntries(['linux', 'osx', 'windows'].map(system => [`terminal.integrated.defaultProfile.${system}`, 'Container shell'])),
});
