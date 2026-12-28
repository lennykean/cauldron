// Lets a page install extensions that a test has made: see `prepare`.
import fs from 'node:fs';
import path from 'node:path';
import { install, openStore } from './store.mjs';
import { until } from './harness.mjs';

/** Made by cli/tools/build.ts. */
const TOOLS = new URL('../../cli/tools/dist/cauldron-tools.wasm', import.meta.url);

async function write(home, container, file, content) {
	await home.exec(container, 'true');
	await home.page.evaluate(async (container, file, content) => {
		await globalThis.testEngine.cauldron.files.write({ container }, file, Uint8Array.from(atob(content), letter => letter.charCodeAt(0)));
	}, container, file, content.toString('base64'));
}

/**
 * `packs` are files as in the store: `NAME.vsix`, with the folder `NAME/extension` next to them. `hidden` are extensions
 * that the page brings itself, and that it does not find. `forged`: see store.mjs.
 */
export async function desktopExtensions(packs, { hidden = [], forged } = {}) {
	const folderOf = pack => path.join(pack.replace(/\.vsix$/, ''), 'extension');
	const store = await openStore(packs.map(folderOf), { forged });
	const manifestOf = pack => JSON.parse(fs.readFileSync(path.join(folderOf(pack), 'package.json'), 'utf8'));

	return {
		args: store.args,
		requests: store.requests,
		setAway: store.setAway,
		hold: store.hold,
		close: () => store.close(),
		async prepare(page) {
			// The page only trusts the key of Open VSX, and only this browser takes the one of the stand-in for it.
			await page.evaluateOnNewDocument(key => {
				// The editor of a project is in a frame of the page: see web/tab.ts. The frames of the hosts are not for this.
				if (window !== top && !window.frameElement?.matches('iframe.place')) return;
				const { importKey } = SubtleCrypto.prototype;
				SubtleCrypto.prototype.importKey = function (format, data, algorithm, ...rest) {
					return importKey.call(this, format, algorithm === 'Ed25519' ? Uint8Array.from(atob(key), letter => letter.charCodeAt(0)) : data, algorithm, ...rest);
				};
			}, store.key);
			if (!hidden.length) return;
			const session = await page.createCDPSession();
			await session.send('Network.enable');
			await session.send('Network.setBlockedURLs', { urls: hidden.map(name => `*/extensions/${name}/*`) });
		},
		/** Containers of a project have Cauldron's programs. Others that a test starts do not. */
		async addPrograms(home, container) {
			await home.exec(container, 'mkdir -p /opt/cauldron/libexec');
			await write(home, container, '/opt/cauldron/libexec/calls', fs.readFileSync(TOOLS));
			await home.exec(container, 'cd /opt/cauldron/libexec && chmod +x calls && ln -sf calls node');
		},
		install: (window, pack) => install(window, `${manifestOf(pack).publisher}.${manifestOf(pack).name}`, until),
	};
}

/** What VS Code's extension host and the extensions have written, and the programs that run. */
export const logs = (home, container) => home.exec(container, 'cd ~/.cauldron/data/logs && find . -type f -size +0 | while read f; do echo "== $f"; tail -n 60 "$f"; done; ps -ef | tail -20').catch(String);
