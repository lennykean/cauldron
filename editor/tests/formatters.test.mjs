// Clicking "Configure..." in the multiple-formatters notification right after opening Notifications Center from the
// status-bar bell icon must open the formatter picker (not get swallowed by the bell icon's "Notifications" tooltip).
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hands, openProject } from './debugging.mjs';
import { desktopExtensions } from './desktop.mjs';
import { openPage, sleep, until } from './harness.mjs';
import { make } from './made.mjs';

const FOLDER = '/workspaces/shop';
const fakeFirst = make('fake-first-formatter', { activationEvents: ['onLanguage:typescript'] }, `
	const vscode = require('vscode');
	exports.activate = ({ subscriptions }) => subscriptions.push(
		(i => (i.text = 'ACTIVE-first', i.show(), i))(vscode.window.createStatusBarItem()),
		vscode.languages.registerDocumentFormattingEditProvider('typescript', {
			provideDocumentFormattingEdits() { return []; }
		})
	);
`);
const fakeSecond = make('fake-second-formatter', { activationEvents: ['onLanguage:typescript'] }, `
	const vscode = require('vscode');
	exports.activate = ({ subscriptions }) => subscriptions.push(
		(i => (i.text = 'ACTIVE-second', i.show(), i))(vscode.window.createStatusBarItem()),
		vscode.languages.registerDocumentFormattingEditProvider('typescript', {
			provideDocumentFormattingEdits() { return []; }
		})
	);
`);

const files = {
	'.cauldron': 'dev:\n  image: node:24-alpine\n',
	'.vscode/settings.json': JSON.stringify({ 'editor.formatOnSave': true }),
	'src/db.ts': 'export const x = 1;\n',
};

let store;
let home;
let shop;

before(async () => {
	store = await desktopExtensions([fakeFirst, fakeSecond]);
	home = await openPage({ address: '', args: store.args, prepare: store.prepare });
	shop = await openProject(home, files);
	await store.install(shop, fakeFirst);
	await store.install(shop, fakeSecond);
	const { open } = hands(() => shop, FOLDER);
	await open('src/db.ts');
	await until(
		'both formatters active',
		async () => /ACTIVE-first/.test(await shop.text('.statusbar')) && /ACTIVE-second/.test(await shop.text('.statusbar')),
		90_000,
	);
});

after(async () => {
	await home?.close().catch(() => {});
	store?.close();
});

async function saveAndOpenBell() {
	await shop.page.click('.editor-instance .view-lines');
	await shop.page.keyboard.type(' ');
	await sleep(300);
	await shop.command('workbench.action.files.save');
	const bell = await until('notifications bell', () => shop.page.evaluate(() => {
		const el = document.querySelector('#status\\.notifications a');
		const r = el?.getBoundingClientRect();
		return r && r.width > 0 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
	}), 15_000);
	await sleep(1500);
	await shop.page.mouse.click(bell.x, bell.y);
}

const configureButton = () => shop.page.evaluate(() => {
	const btn = [...document.querySelectorAll('.notifications-center .monaco-button')].find(b => b.textContent?.trim() === 'Configure...');
	if (!btn) return null;
	const r = btn.getBoundingClientRect();
	if (r.width === 0 || r.height === 0) return null;
	const cx = r.x + r.width / 2;
	const cy = r.y + r.height / 2;
	const hit = document.elementFromPoint(cx, cy);
	return { cx, cy, hitSame: hit === btn || btn.contains(hit), hitClass: hit?.className ?? '' };
});

const hoverOverButton = () => shop.page.evaluate(() => {
	const btn = [...document.querySelectorAll('.notifications-center .monaco-button')].find(b => b.textContent?.trim() === 'Configure...');
	if (!btn) return null;
	const br = btn.getBoundingClientRect();
	const cx = br.x + br.width / 2;
	const cy = br.y + br.height / 2;
	for (const hover of document.querySelectorAll('.workbench-hover.compact')) {
		const hr = hover.getBoundingClientRect();
		if (hr.width > 0 && hr.height > 0 && cx >= hr.left && cx <= hr.right && cy >= hr.top && cy <= hr.bottom) {
			return {
				text: hover.textContent?.trim() ?? '',
				pointerEvents: getComputedStyle(hover).pointerEvents,
			};
		}
	}
	return null;
});

const quickPickItems = () => shop.page.evaluate(() => {
	const qi = document.querySelector('.quick-input-widget');
	if (!qi || getComputedStyle(qi).display === 'none') return null;
	return [...qi.querySelectorAll('.monaco-list-row')].map(r => r.textContent?.trim() ?? '');
});

test('Configure... stays clickable even while the bell compact hover sits directly over it', { timeout: 120_000 }, async () => {
	await saveAndOpenBell();
	await until('Configure... button', configureButton, 15_000);
	// Wait until VS Code's compact status-bar tooltip actually appears over the Configure... button.
	const hover = await until('compact hover over Configure...', hoverOverButton, 10_000);
	assert.equal(hover.pointerEvents, 'none', `compact hover (${hover.text}) must have pointer-events: none`);

	const btn = await configureButton();
	assert.equal(btn.hitSame, true, `Configure... must not be covered by a hover tooltip (got ${btn.hitClass})`);

	// Move directly up from the bell onto Configure... and click like a person.
	await shop.page.mouse.move(btn.cx, btn.cy);
	await sleep(50);
	await shop.page.mouse.down();
	await sleep(150);
	await shop.page.mouse.up();

	const items = await until('formatter picker', async () => {
		const list = await quickPickItems();
		return list && list.length >= 2 ? list : null;
	}, 10_000);
	assert.ok(items.some(text => text.includes('fake-first-formatter')), `picker lists fake-first-formatter: ${JSON.stringify(items)}`);
	assert.ok(items.some(text => text.includes('fake-second-formatter')), `picker lists fake-second-formatter: ${JSON.stringify(items)}`);
	await shop.page.keyboard.press('Escape');
});
