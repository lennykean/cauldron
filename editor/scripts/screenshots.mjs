// Takes the pictures of the page in screenshots/, in both themes: npm run screenshots. Build the page first.
import path from 'node:path';
import { openPage, sleep, until } from '../tests/harness.mjs';
import { root } from './paths.mjs';

for (const theme of ['light', 'dark']) {
	const editor = await openPage();
	try {
		await editor.page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
		await editor.run('web');
		await editor.run('database');
		await editor.command('cauldron.openTerminal', 'web');
		await editor.typeInTerminal('echo Hello from a container\r');
		await until('the output', async () => /^Hello from a container$/m.test(await editor.terminal()));
		await sleep(1000); // for animations
		await editor.screenshot(path.join(root, 'screenshots', `page-${theme}.png`));
	} finally {
		await editor.close();
	}
}
