// What somebody does in the editor and to debug, for the tests of the languages and debuggers.
import path from 'node:path';
import { until } from './harness.mjs';

/** `shop` returns the window of the project, as soon as there is one. */
export function hands(shop, folder) {
	async function open(file) {
		await shop().page.evaluate(file => { globalThis.editor.commands.executeCommand('vscode.open', globalThis.editor.URI.file(file)); }, `${folder}/${file}`);
		// Each group has a tab in front, also the one with a preview.
		await until(`${file} in front`, async () => (await shop().text('.editor-group-container.active .tab.active .label-name')) === path.basename(file));
		await until('its text', () => shop().page.$('.view-line span'));
	}

	/** Clicks into the first word of this text. */
	async function clickOn(text) {
		const place = await until(`"${text}"`, () => shop().page.evaluate(text => {
			for (const line of document.querySelectorAll('.editor-instance .view-line')) {
				let before = line.textContent.replaceAll('\u00a0', ' ').indexOf(text);
				if (before < 0) continue;
				// Each color is an element of its own.
				const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
				for (let node; (node = walker.nextNode()); before -= node.length) {
					if (before >= node.length) continue;
					const range = document.createRange();
					range.setStart(node, before);
					range.setEnd(node, before + 1);
					const { x, y, height, width } = range.getBoundingClientRect();
					return { x: x + width, y: y + height / 2 };
				}
			}
		}, text));
		await shop().page.mouse.click(place.x, place.y);
		return place;
	}

	/** Clicks next to the number of a line, where the red dot appears. */
	async function clickNextTo(line) {
		const number = await until(`line ${line}`, async () => {
			for (const one of await shop().page.$$('.margin-view-overlays .line-numbers')) if ((await one.evaluate(e => e.textContent)) === String(line)) return one;
		});
		const { x, y, height } = await number.boundingBox();
		await shop().page.mouse.click(x - 8, y + height / 2);
		await until('the red dot', () => shop().page.$('.codicon-debug-breakpoint, .codicon-debug-breakpoint-unverified'), 5000);
	}

	/** The line where the program stands, as the editor shows it. */
	const standsAt = line => until(`the program to stop at line ${line}`, () => shop().page.evaluate(line => {
		const middle = element => { const { top, height } = element.getBoundingClientRect(); return top + height / 2; };
		const mark = document.querySelector('.glyph-margin-widgets [class*="codicon-debug-stackframe"], .glyph-margin-widgets [class*="codicon-debug-breakpoint-stackframe"]');
		const number = mark && [...document.querySelectorAll('.margin-view-overlays .line-numbers')].find(one => Math.abs(middle(one) - middle(mark)) < 4);
		return number?.textContent === String(line);
	}, line), 120_000);

	const variables = () => shop().text('.debug-variables .monaco-list-row');
	const hasVariable = (name, value) => until(`${name} in the variables`, async () => (await variables()).split('\n').some(row => row.replaceAll(/\s/g, '') === `${name}=${value}`.replaceAll(' ', '')), 60_000);
	const isOver = (ms = 60_000) => until('the end of the program', () => shop().page.evaluate(() => !document.querySelector('.debug-toolbar')?.checkVisibility()), ms);
	/** The line says that a program that runs already stops there. */
	const isConnected = program => until('the news at the line', () => shop().page.evaluate(program => [...document.querySelectorAll('.view-line span')].some(one => getComputedStyle(one, '::after').content.includes(`stops here in ${program}`)), program), 40_000);

	return { open, clickOn, clickNextTo, standsAt, variables, hasVariable, isOver, isConnected };
}

/** Makes a project with these files, as somebody who opens it, and returns its window when all of it runs. */
export async function openProject(home, files, ms = 240_000, name = 'shop') {
	await home.exec('', '').catch(() => {});
	await home.page.evaluate(async (files, volume) => {
		const { docker, cauldron } = globalThis.testEngine;
		await docker.volumes.create({ Name: volume });
		for (const [name, text] of Object.entries(files)) {
			for (const { index } of name.matchAll(/\//g)) await cauldron.files.createFolder({ volume }, `/${name.slice(0, index)}`).catch(() => {});
			await cauldron.files.write({ volume }, `/${name}`, new TextEncoder().encode(text));
		}
		void (async () => { for await (const _ of await cauldron.environments.create({ from: { volume } })) { /* It goes on without this client. */ } })();
	}, files, name);
	let last;
	await until('the containers of the project', async () => {
		const containers = await home.page.evaluate(async dev => (await globalThis.testEngine.cauldron.environments.list()).find(({ containers }) => containers.some(({ name }) => name === dev))?.containers.map(({ name, state, text }) => ({ name, state, text })), `${name}-dev`);
		const now = JSON.stringify(containers);
		if (now !== last) console.log(last = now);
		return containers?.length && containers.every(({ state }) => state === 'running');
	}, ms);
	const window = await home.openWindow(`?project=${name}`);
	await until('the keyboard', () => window.page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), 30_000);
	return window;
}
