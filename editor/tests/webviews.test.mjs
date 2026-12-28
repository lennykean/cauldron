// Webviews beyond Markdown: PDF files, notebooks and web pages. They use workers, dynamic imports and frames.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openEditor, sleep, until } from './harness.mjs';

/** @type {Awaited<ReturnType<typeof openEditor>>} */
let editor;
let app; // a small web server on this computer, in place of an app in a container
before(async () => {
	app = http.createServer((_request, response) => {
		response.setHeader('content-type', 'text/html');
		response.end('<h1>An app</h1><p id="p"></p><script>document.getElementById("p").textContent = "Its script ran."</script>');
	});
	await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
	editor = await openEditor();
});
after(async () => { await editor?.close(); app?.closeAllConnections(); app?.close(); });

/** Waits until one of the sandboxed pages shows the text. */
const webviewWith = wanted => until(`a webview with "${wanted}"`, async () => {
	for (const frame of editor.page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
		const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
		if (text.includes(wanted)) return frame;
	}
}, 20000);

test('a PDF file opens', async () => {
	await editor.write('demo.pdf', `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 44>>stream
BT /F1 24 Tf 40 100 Td (Hello from PDF) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`);
	await editor.open('demo.pdf', { preview: false });
	await webviewWith('Hello from PDF');
});

test('a notebook shows its saved output', async () => {
	await editor.write('demo.ipynb', JSON.stringify({
		cells: [{
			cell_type: 'code', execution_count: 1, metadata: {}, source: ['print("hi")'],
			outputs: [
				{ output_type: 'stream', name: 'stdout', text: ['text output\n'] },
				{ output_type: 'display_data', metadata: {}, data: { 'text/html': ['<b id="b">HTML output</b><script>document.getElementById("b").textContent += ", its script ran"</script>'] } },
			],
		}],
		metadata: { language_info: { name: 'python' } }, nbformat: 4, nbformat_minor: 5,
	}));
	await editor.open('demo.ipynb', { preview: false });
	await editor.clickInDialog('Open Notebook'); // it asks whether to trust the file
	await webviewWith('text output');
	await webviewWith('HTML output, its script ran');
});

test('a webview can replace its content, and keeps its scroll position', async () => {
	// The page with the old content stays on screen while the new one loads. Only the new one may get the file.
	for (const title of ['First', 'Second', 'Third']) {
		await editor.command('demo-container.showPicture', title);
		const frame = await webviewWith(title);
		await until(`the picture under "${title}"`, () => frame.evaluate(() => document.querySelector('img')?.naturalWidth === 96), 5000);
		if (title === 'First') {
			await frame.evaluate(() => scrollTo(0, 500));
			await sleep(300);
		} else {
			await until('the old scroll position', () => frame.evaluate(() => Math.abs(scrollY - 500) < 5), 5000);
		}
	}
});

test('Simple Browser shows an app that runs on this computer', async () => {
	const address = `http://localhost:${app.address().port}/`;
	await editor.start('simpleBrowser.show', address);
	const frame = await until('the app', () => editor.page.frames().find(f => f.url().startsWith(address)));
	await until('its script', async () => (await frame.evaluate(() => document.body.innerText)).includes('Its script ran.'));
});

test('an editor moves to a window of its own', async () => {
	await editor.open('README.md', { preview: false });
	await until('the file', async () => (await editor.text('.editor-group-container.active .view-lines')).includes('# Demo container'));
	await editor.start('workbench.action.moveEditorToNewWindow');
	const text = await until('the new window', async () => {
		for (const page of await editor.browser.pages()) {
			if (page !== editor.page && page.url() === 'about:blank') {
				const lines = await page.evaluate(() => document.querySelector('.view-lines')?.textContent ?? '');
				if (lines) return lines;
			}
		}
	});
	assert.match(text, /Demo.container/);
});

const visibleOverlay = () => editor.page.evaluate(() => {
	const el = [...document.querySelectorAll('.webview-overlay-content')]
		.find(one => getComputedStyle(one).visibility !== 'hidden' && one.getBoundingClientRect().width > 0);
	if (!el) return undefined;
	return {
		inert: el.inert,
		stale: el.classList.contains('cauldron-webview-stale'),
		dimmed: el.classList.contains('cauldron-webview-dimmed'),
		opacity: parseFloat(getComputedStyle(el).opacity),
		hasFocus: document.hasFocus(),
	};
});

test('a webview blocks clicks and keys while extensions restart, dims after 300 ms, and recovers on new content', async () => {
	await editor.command('workbench.action.closeAllEditors');
	const firstHost = await editor.command('demo-container.showButton', 1500);
	const oldFrame = await until('the button from the first host', async () => {
		for (const frame of editor.page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
			const host = await frame.evaluate(() => document.querySelector('#go')?.dataset.host).catch(() => undefined);
			if (host === firstHost) return frame;
		}
	}, 20000);
	const box = await (await oldFrame.$('#go')).boundingBox();
	assert.ok(box);
	const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];

	// Clicking works before restart and focuses the button inside the webview.
	await editor.page.mouse.click(cx, cy);
	await until('the first click answered', () => oldFrame.evaluate(() => document.getElementById('acked')?.textContent === '1'), 5000);
	assert.equal(await oldFrame.evaluate(() => document.activeElement?.id), 'go');

	const started = Date.now();
	await editor.start('workbench.action.restartExtensionHost');
	const atStart = await until('the view to become inert', async () => {
		const state = await visibleOverlay();
		return state?.inert ? state : false;
	}, 5000);
	assert.equal(atStart.stale, true);
	if (Date.now() - started < 250) {
		assert.equal(atStart.dimmed, false, 'should not dim before 300 ms');
	}

	// Clicks and keyboard input must not reach the old focused button, while the window keeps focus.
	await editor.page.mouse.click(cx, cy);
	await editor.page.keyboard.press('Enter');
	await editor.page.keyboard.press('Space');
	assert.equal(await oldFrame.evaluate(() => document.getElementById('clicks')?.textContent), '1');

	const dimmed = await until('the view to dim after 300 ms', async () => {
		const state = await visibleOverlay();
		return state?.dimmed && state.opacity < 0.8 ? state : false;
	}, 3000);
	assert.equal(dimmed.hasFocus, true, 'window lost focus when the view became inert');
	if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, '321-dimmed.png'));
	await editor.page.mouse.click(cx, cy);
	assert.equal(await oldFrame.evaluate(() => document.getElementById('clicks')?.textContent), '1');

	// Once the new extension host replaces the content, the view becomes active and interactive again.
	const newFrame = await until('the button from the new host', async () => {
		for (const frame of editor.page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
			const host = await frame.evaluate(() => document.querySelector('#go')?.dataset.host).catch(() => undefined);
			if (host && host !== firstHost) return frame;
		}
	}, 20000);
	const recovered = await until('the view to recover after new content loads', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale && !state.dimmed && state.opacity === 1 ? state : false;
	}, 5000);
	assert.equal(recovered.inert, false);
	if (process.env.SHOTS) await editor.screenshot(path.join(process.env.SHOTS, '321-recovered.png'));

	await editor.page.mouse.click(cx, cy);
	await until('the click answered by the new host', () => newFrame.evaluate(() => document.getElementById('acked')?.textContent === '1'), 5000);
});

test('a webview that nobody brings back does not stay dimmed for ever', async () => {
	await editor.command('workbench.action.closeAllEditors');
	await editor.command('demo-container.showStatic');
	await webviewWith('Still here');

	await editor.start('workbench.action.restartExtensionHost');
	await until('the static view to dim', async () => {
		const state = await visibleOverlay();
		return state?.inert && state.dimmed && state.opacity < 0.8 ? state : false;
	}, 5000);
	await until('the static view to clear after the limit', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale && !state.dimmed && state.opacity === 1 ? state : false;
	}, 25000);
});

async function buttonFrame(excludeHosts = []) {
	return until('the button frame', async () => {
		for (const frame of editor.page.frames().filter(f => f.url().includes('/pre/sandboxed.html'))) {
			const host = await frame.evaluate(() => document.querySelector('#go')?.dataset.host).catch(() => undefined);
			if (host && !excludeHosts.includes(host)) return { frame, host };
		}
	}, 25000);
}

async function pressAndCount(frame) {
	await frame.evaluate(() => {
		globalThis.__keys = 0;
		addEventListener('keydown', () => { globalThis.__keys++; });
	});
	await editor.page.keyboard.press('a');
	await editor.page.keyboard.press('b');
	await until('two keys to arrive in the view', () => frame.evaluate(() => globalThis.__keys === 2), 5000);
	assert.equal(await frame.evaluate(() => document.hasFocus()), true);
}

test('a focused webview keeps the keyboard across a quick, a slow, and a double restart', async () => {
	// Quick restart (under 300 ms, does not dim)
	await editor.command('workbench.action.closeAllEditors');
	const firstHost = await editor.command('demo-container.showButton', 0);
	const { frame: quickOld } = await buttonFrame();
	await (await quickOld.$('#go')).click();
	assert.equal(await quickOld.evaluate(() => document.hasFocus()), true);

	await editor.start('workbench.action.restartExtensionHost');
	const { frame: quickFresh, host: secondHost } = await buttonFrame([firstHost]);
	await until('quick view to recover', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale;
	}, 5000);
	await pressAndCount(quickFresh);

	// Slow restart (dims while waiting, then restores focus)
	await editor.command('workbench.action.closeAllEditors');
	const slowHost = await editor.command('demo-container.showButton', 1200);
	const { frame: slowOld } = await buttonFrame();
	await (await slowOld.$('#go')).click();
	assert.equal(await slowOld.evaluate(() => document.hasFocus()), true);

	await editor.start('workbench.action.restartExtensionHost');
	await until('slow view to dim', async () => {
		const state = await visibleOverlay();
		return state?.inert && state.dimmed;
	}, 5000);
	const { frame: slowFresh } = await buttonFrame([slowHost]);
	await until('slow view to recover', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale && !state.dimmed;
	}, 5000);
	await pressAndCount(slowFresh);

	// Second restart right after the first (while still stale) does not forget focus
	await editor.command('workbench.action.closeAllEditors');
	const doubleHost = await editor.command('demo-container.showButton', 800);
	const { frame: doubleOld } = await buttonFrame();
	await (await doubleOld.$('#go')).click();
	assert.equal(await doubleOld.evaluate(() => document.hasFocus()), true);

	await editor.start('workbench.action.restartExtensionHost');
	await until('view to become inert on first restart', async () => (await visibleOverlay())?.inert, 5000);
	await sleep(250);
	await editor.start('workbench.action.restartExtensionHost');
	const { frame: doubleFresh } = await buttonFrame([doubleHost, secondHost]);
	await until('view to recover after double restart', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale && !state.dimmed;
	}, 10000);
	await pressAndCount(doubleFresh);
});

test('a recovering webview does not steal focus when somebody went to the editor or a terminal meanwhile', async () => {
	await editor.command('workbench.action.closeAllEditors');
	const firstHost = await editor.command('demo-container.showButton', 1800);
	const { frame: oldFrame } = await buttonFrame();
	await editor.write('stay.txt', '');
	await editor.open('stay.txt', { preview: false });
	await editor.command('workbench.action.moveEditorToRightGroup');
	await until('the editor', () => editor.page.$('.monaco-editor[data-uri$="stay.txt"]'));

	// Focus the view, restart, then click into the editor while the view is stale.
	await (await oldFrame.$('#go')).click();
	assert.equal(await oldFrame.evaluate(() => document.hasFocus()), true);
	await editor.start('workbench.action.restartExtensionHost');
	await until('the view to become inert', async () => (await visibleOverlay())?.inert, 5000);
	await editor.page.click('.monaco-editor[data-uri$="stay.txt"] .view-lines');
	await editor.page.keyboard.type('hello');

	const { frame: freshFrame, host: secondHost } = await buttonFrame([firstHost]);
	await until('the view to recover', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale;
	}, 10000);
	await sleep(300);
	await editor.page.keyboard.type('world');
	await until('all text in the editor', async () => {
		const text = await editor.page.$eval('.monaco-editor[data-uri$="stay.txt"] .view-lines', el => el.textContent);
		return text?.includes('helloworld');
	}, 5000);
	assert.equal(await freshFrame.evaluate(() => document.hasFocus()), false);

	// Same when somebody opens and focuses a terminal while the view is still stale (1800 ms revive).
	await (await freshFrame.$('#go')).click();
	assert.equal(await freshFrame.evaluate(() => document.hasFocus()), true);

	await editor.start('workbench.action.restartExtensionHost');
	await until('the view to become inert again', async () => (await visibleOverlay())?.inert, 5000);
	await editor.command('demo-container.openTerminal');
	await until('terminal input while view is still stale', async () => {
		const wrapper = await editor.page.$('.terminal-wrapper.active');
		if (!wrapper) return false;
		await wrapper.click();
		return editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
	}, 10000);
	assert.equal((await visibleOverlay())?.inert, true, 'view should still be stale when terminal took focus');

	const { frame: thirdFrame } = await buttonFrame([firstHost, secondHost]);
	await until('the view to recover after terminal focus', async () => {
		const state = await visibleOverlay();
		return state && !state.inert && !state.stale;
	}, 10000);
	await sleep(300);
	assert.equal(await editor.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), true);
	assert.equal(await thirdFrame.evaluate(() => document.hasFocus()), false);
	await editor.command('workbench.action.terminal.killAll');
});
