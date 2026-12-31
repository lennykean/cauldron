// The real workbench, Settings webview and preferences bridge. No program is started.
// The refusal case has its own disposable browser, stand-in engine and store.
import assert from 'node:assert/strict';
import test from 'node:test';
import { engineOf } from '../../tests/story/containers.ts';
import { openPage, until } from './harness.mjs';

const title = 'Cauldron Settings';
const helper = { name: 'Helper', installCommand: 'printf', installArguments: 'setup', command: 'echo', arguments: 'hello' };
const commandFields = [
	['Install Command', 'installCommand'],
	['Install arguments', 'installArguments', 'Arguments'],
	['MCP Install Command', 'mcpInstallCommand'],
	['Start Command', 'command'],
	['Start arguments', 'arguments', 'Arguments'],
];
const search = 'input[type="search"][aria-label="Search settings"]';
const rail = 'nav[aria-label="Settings"]';
const agents = '#settings-heading-agents + div';
const current = `${rail} button[aria-current="true"]`;
const detail = 'section[aria-labelledby="agent-name"]';
const field = name => `${detail} [aria-label="${name}"]`;
const checkbox = `${detail} input[type="checkbox"]`;
const nameField = `${detail} input[type="text"]`;
const file = 'cauldron-agent-preferences.cauldron.json';
const standIn = 'cauldron-agent-preferences.stand-ins';
const timeout = 90_000;

// Get a fresh handle and use actual pointer events, including across iframe boundaries.
async function clickNamed(root, selector, text) {
	const target = await until(`visible ${text}`, async () => {
		for (const element of await root.$$(selector)) {
			if (await element.evaluate((e, name) => e.checkVisibility() && e.textContent.trim() === name, text)) return element;
			await element.dispose();
		}
	});
	try { await target.click(); } finally { await target.dispose(); }
}

async function activeTab(editor, name) {
	const labels = '.tabs-container .tab.active .label-name';
	await until(`active ${name} tab`, () => editor.page.$$eval(labels, (all, name) =>
		all.some(e => e.checkVisibility() && e.textContent.trim() === name), name));
	assert.equal((await editor.tabs()).filter(t => t === name).length, 1);
}

async function chooseWithKeys(page, name) {
	// Stop before every key if the intended menu or its enabled target disappears.
	const position = () => page.evaluate(name => {
		const label = [...document.querySelectorAll('.monaco-menu .action-label')].find(e =>
			e.checkVisibility() && e.textContent.trim() === name);
		const menu = label?.closest('.monaco-menu');
		const item = label?.closest('.action-item');
		if (!menu?.contains(document.activeElement) || !item || label.closest('[aria-disabled="true"], .disabled')) return;
		const rows = [...menu.querySelectorAll('.action-item')];
		return { count: rows.length, focused: item.contains(document.activeElement), index: rows.indexOf(item) };
	}, name);
	const initial = await position();
	assert.ok(initial && initial.index >= 0, 'keyboard focus outside the Gear menu');
	for (let steps = 0; steps <= initial.count; steps++) {
		const current = await position();
		assert.ok(current && current.index === initial.index, 'menu changed during keyboard navigation');
		if (current.focused) {
			console.log(name, 'focused before Enter, arrows', steps);
			await page.keyboard.press('Enter');
			return;
		}
		if (steps < initial.count) await page.keyboard.press('ArrowDown');
	}
	assert.fail(name + ' never focused');
}

async function gear(editor, name) {
	const { page } = editor;
	const manage = await page.waitForSelector('.activitybar [aria-label="Manage"], .activitybar .codicon-settings-view-bar-icon', { visible: true });
	await manage.click();
	const items = '.monaco-menu .action-label';
	const labels = await until('Settings in the gear menu', async () => {
		const names = await page.$$eval(items, nodes => nodes.filter(e => e.checkVisibility()).map(e => e.textContent.trim()));
		return names.includes('Settings') && names;
	});
	assert.equal(labels[labels.indexOf('Settings') + 1], title);
	if (name === title) {
		await chooseWithKeys(page, name);
		return activeTab(editor, name);
	}
	assert.equal(name, 'Settings');
	await nativeSettings(editor);
}

// The pinned workbench opens native Settings in a dialog over the regular editor tabs.
async function nativeSettings(editor) {
	const { page } = editor;
	const observer = await page.evaluateHandle(title => {
		const tabs = () => [...document.querySelectorAll('.tabs-container .tab')].filter(tab =>
			!tab.closest('.modal-editor-part') && tab.querySelector('.label-name')?.textContent.trim() === title);
		const original = tabs()[0];
		const same = () => original?.isConnected && tabs().length === 1 && tabs()[0] === original;
		let kept = same();
		const watch = new MutationObserver(() => { kept &&= same(); });
		watch.observe(document.body, { subtree: true, childList: true, characterData: true });
		const events = [];
		function capture(event) {
			if (event.key !== 'Enter') return;
			const item = event.target.closest?.('.monaco-menu .action-item');
			const label = item?.querySelector('.action-label');
			events.push(event.isTrusted && item?.contains(document.activeElement) && label?.checkVisibility()
				&& label.textContent.trim() === 'Settings' && !label.closest('[aria-disabled="true"], .disabled'));
		}
		document.addEventListener('keydown', capture, { capture: true, passive: true });
		return {
			valid: () => kept && same() && events.length === 1 && events[0] === true,
			dispose() {
				watch.disconnect();
				document.removeEventListener('keydown', capture, true);
			},
		};
	}, title);
	try {
		await chooseWithKeys(page, 'Settings');
		await until('focused native Settings dialog', () => page.evaluate(() => {
			const dialogs = document.querySelectorAll('.modal-editor-part');
			const dialog = dialogs[0];
			const editors = document.querySelectorAll('.settings-editor');
			const native = editors[0];
			return dialogs.length === 1 && dialog.matches('[role="dialog"][aria-modal="true"]')
				&& dialog.checkVisibility() && dialog.querySelector('.modal-editor-title .label-name')?.textContent.trim() === 'Settings'
				&& editors.length === 1 && native.checkVisibility() && dialog.contains(native)
				&& document.hasFocus() && native.contains(document.activeElement);
		}));
		assert.ok(await observer.evaluate(o => o.valid()), 'trusted native Enter over the original Cauldron Settings tab');
		assert.ok(!(await editor.tabs()).includes('Settings'));
		await activeTab(editor, title);
		await page.keyboard.press('Escape');
		await until('native Settings closed', () => page.evaluate(() =>
			!document.querySelector('.modal-editor-part, .settings-editor')));
		const frame = await settings(editor);
		await until('Cauldron Settings regained focus', () => focused(frame, search));
		assert.ok(await observer.evaluate(o => o.valid()));
		assert.ok(!(await editor.tabs()).includes('Settings'));
		console.log('native dialog focused and dismissed, original Cauldron Settings tab focused');
	} finally {
		try { await observer.evaluate(o => o.dispose()); } finally { await observer.dispose(); }
	}
}

async function palette(editor) {
	const { page } = editor;
	await page.keyboard.press('F1');
	const hasInput = () => page.evaluate(() => document.hasFocus() && !!document.activeElement.closest('.quick-input-widget'));
	await until('command palette focus', hasInput);
	await page.keyboard.type(title);
	await until('exact selected Cauldron Settings palette entry', () => page.evaluate(name => {
		const row = document.querySelector('.quick-input-widget .monaco-list-row.focused');
		return row?.checkVisibility() && row.querySelector('.label-name')?.textContent.trim() === name;
	}, title));
	assert.ok(await hasInput());
	await page.keyboard.press('Enter');
	await activeTab(editor, title);
}

// Reacquire after every editor or window change. A retained hidden webview is not proof of focus.
async function settings(editor) {
	await activeTab(editor, title);
	const frame = await editor.webview('settings');
	await frame.waitForSelector('#settings-heading-agents', { visible: true });
	assert.equal(await frame.$eval('#settings-heading-agents', e => e.innerText.trim()), 'Agents');
	return frame;
}

const focused = (frame, selector) => frame.evaluate(s => {
	const field = document.querySelector(s);
	return document.hasFocus() && field?.checkVisibility() && document.activeElement === field;
}, selector);

async function roundTrip(page) {
	assert.ok(await page.evaluate(() => document.hasFocus() && !document.hidden));
	const other = await page.browser().newPage();
	try {
		assert.equal(other.url(), 'about:blank');
		await other.bringToFront();
		await until('blank tab in front', async () => await other.evaluate(() => document.hasFocus())
			&& await page.evaluate(() => document.hidden && !document.hasFocus()));
		await page.bringToFront();
		await until('editor window in front', () => page.evaluate(() => !document.hidden && document.hasFocus()));
	} finally {
		await other.close();
	}
}

async function readBytes(page, name) {
	return page.evaluate(async name => {
		const root = await navigator.storage.getDirectory();
		try {
			const handle = await root.getFileHandle(name);
			return [...new Uint8Array(await (await handle.getFile()).arrayBuffer())];
		} catch (error) {
			if (error.name === 'NotFoundError') return null;
			throw error;
		}
	}, name);
}

async function stored(page) {
	const bytes = await readBytes(page, file);
	return bytes && JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes)));
}

async function noSessions(page, terminals, step) {
	const count = (await terminals.list()).length;
	console.log(step, 'engine sessions', count);
	assert.equal(count, 0);
	assert.equal(await page.$$eval('.terminal-wrapper', all => all.length), 0);
}

async function checkRows(frame, expected) {
	const names = await frame.$$eval(`${agents} button`, buttons =>
		buttons.filter(b => b.checkVisibility()).map(b => b.innerText.trim()));
	assert.deepEqual(names, expected);
}

async function checkSelection(frame, name) {
	assert.deepEqual(await frame.$$eval(current, buttons => buttons.map(b => b.innerText.trim())), [name]);
	assert.equal(await frame.$eval('#agent-name', h => h.innerText.trim()), name);
}

async function selectAgent(frame, name) {
	await clickNamed(frame, `${agents} button`, name);
	await checkSelection(frame, name);
}

// Check the visible label and computed accessible name on the same control.
async function namedControl(frame, selector, role, name, label) {
	const control = await frame.$(selector);
	assert.ok(control, name);
	try {
		const labels = await control.evaluate(el => [...el.labels]
			.filter(label => label.checkVisibility()).map(label => (label.querySelector('span') ?? label).innerText.trim()));
		assert.deepEqual(labels, [label], name);
		const node = await frame.accessibility.snapshot({ root: control, interestingOnly: false });
		assert.equal(node?.role, role, name);
		assert.equal(node?.name, name);
	} finally {
		await control.dispose();
	}
}

async function checkForm(frame, values, customName) {
	const fields = commandFields.filter(([, key]) => !customName || key !== 'mcpInstallCommand');
	const inputs = await frame.$$eval(`${nameField}, ${detail} textarea`, all => all.map(el => [
		el.getAttribute('aria-label'), el.value,
	]));
	assert.deepEqual(inputs, [
		...(customName ? [[null, customName]] : []),
		...fields.map(([name, key]) => [name, values[key] ?? '']),
	]);
	if (customName) await namedControl(frame, nameField, 'textbox', 'Name', 'Name');
	for (const [name, , label = name] of fields) {
		await namedControl(frame, field(name), 'textbox', name, label);
	}
}

async function checkAgent(frame, agent, enabled = true) {
	await checkSelection(frame, agent.name);
	await checkForm(frame, agent, agent === helper ? helper.name : undefined);
	const expected = [['Enabled', enabled]];
	if (enabled && agent !== helper) {
		expected.push(['Use Cauldron MCP', agent.name === 'Claude Code']);
	}
	assert.deepEqual(await frame.$$eval(checkbox, boxes => boxes.map(box =>
		[box.labels[0].innerText.trim(), box.checked])), expected);
	for (const [label] of expected) {
		await namedControl(frame, `::-p-aria([name="${label}"][role="checkbox"])`, 'checkbox', label, label);
	}
	assert.deepEqual(await frame.$$eval(`${detail} button`, buttons => buttons.map(b =>
		[b.innerText.trim(), b.disabled, b.getAttribute('aria-label')])), [
		['Save', true, null], ['Cancel', true, null], ['Remove', false, `Remove ${agent.name}`],
	]);
}

test('Cauldron Settings keeps the working field, custom ID and choices across a reload', { timeout }, async () => {
	const editor = await openPage({ address: '' });
	const { page } = editor;
	const origin = new URL(page.url()).origin;
	try {
		console.log('ordinary workbench', await editor.browser.version());
		let { terminals } = (await engineOf(page)).cauldron;
		await noSessions(page, terminals, 'initial');
		assert.equal(await readBytes(page, file), null);
		await gear(editor, title);
		let frame = await settings(editor);
		await until('initial search focus', () => focused(frame, search));
		const { adapters } = await editor.command('_cauldron.readAgentPreferences');
		const names = ['Claude Code', 'Codex', 'OpenCode', 'Antigravity'];
		assert.deepEqual(adapters.map(a => a.name), names);
		const [claude, codex] = adapters;
		await checkRows(frame, [...names, 'Add Agent']);
		await page.keyboard.press('Tab');
		await until('Environment focused', () => focused(frame, current));
		assert.equal(await frame.$eval(current, b => b.innerText.trim()), 'Storage and startup');
		await editor.press('Shift', 'Tab');
		assert.ok(await focused(frame, search));

		await gear(editor, 'Settings');
		await palette(editor);
		frame = await settings(editor);
		assert.ok(!(await editor.tabs()).includes('Settings'));
		console.log('gear order, keyboard, native Settings and singleton palette entry');

		await selectAgent(frame, claude.name);
		await checkAgent(frame, claude);
		assert.doesNotMatch(await frame.$eval(detail, e => e.innerText), /Resume on startup|Automatic checkpoints|Reset to Defaults/i);
		await frame.click(search);
		await page.keyboard.type('codex');
		await checkRows(frame, [codex.name]);
		assert.equal(await frame.$eval(`${search} + [role="status"]`, el => el.innerText.trim()), '2 results');
		await page.keyboard.press('Tab');
		assert.ok(await focused(frame, 'button[aria-label="Clear search"]'));
		await page.keyboard.press('Tab');
		assert.equal(await frame.$eval(`${rail} button:focus`, el => el.innerText.trim()), 'Bind mounts');
		await page.keyboard.press('Tab');
		assert.ok(await focused(frame, `${agents} button`), 'filtered Codex focused');
		await page.keyboard.press('Enter');
		await checkAgent(frame, codex);
		await frame.click(search);
		await page.keyboard.press('End');
		await editor.press('Shift', 'Home');
		await page.keyboard.press('Backspace');
		await checkRows(frame, [...names, 'Add Agent']);
		await checkSelection(frame, codex.name);

		// A draft belongs to the selected agent until an explicit Save or Cancel.
		await frame.click(field('Start arguments'));
		await page.keyboard.type('--draft');
		await selectAgent(frame, claude.name);
		await checkAgent(frame, claude);
		await selectAgent(frame, codex.name);
		await checkForm(frame, { ...codex, arguments: '--draft' });
		await clickNamed(frame, 'button', 'Cancel');
		await until('Codex refocused after Cancel', () => focused(frame, current));
		await checkAgent(frame, codex);
		for (const preset of adapters.slice(2)) {
			await selectAgent(frame, preset.name);
			await checkAgent(frame, preset);
		}

		await editor.command('workbench.action.files.newUntitledFile');
		const code = '.part.editor .monaco-editor';
		const editing = () => page.evaluate(s =>
			document.hasFocus() && !!document.activeElement?.closest(s)?.checkVisibility(), code);
		await until('Untitled editor focus', editing);
		await page.keyboard.type('alpha');
		await roundTrip(page);
		assert.ok(await editing(), 'the editor retained focus');
		await page.keyboard.type(' beta');
		await until('both parts in the editor', () => page.$$eval(`${code} .view-line`, lines =>
			lines.filter(e => e.checkVisibility()).map(e => e.textContent.replaceAll('\u00a0', ' ')).join('') === 'alpha beta'));
		assert.ok(await editing());
		await editor.command('workbench.action.revertAndCloseActiveEditor');

		// A normal clean editor tab can coexist with the Settings webview.
		await editor.command('workbench.action.files.newUntitledFile');
		await until('clean editor focused', editing);
		const other = await page.$eval('.tabs-container .tab.active .label-name', el => el.textContent.trim());
		assert.match(other, /^Untitled-\d+$/);
		await activeTab(editor, other);
		assert.equal((await editor.tabs()).filter(t => t === title).length, 1);
		await palette(editor);
		frame = await settings(editor);
		await selectAgent(frame, 'Add Agent');
		await until('Name focused', () => focused(frame, nameField));
		await page.keyboard.type('Hel');
		await roundTrip(page);
		frame = await settings(editor);
		assert.ok(await focused(frame, nameField), 'Name retained focus on window return');
		assert.equal(await frame.$eval(nameField, field => field.value), 'Hel');
		await clickNamed(page, '.tabs-container .tab .label-name', other);
		await activeTab(editor, other);
		await until('selected clean tab focused', editing);
		assert.equal((await editor.tabs()).filter(t => t === title).length, 1);
		await palette(editor);
		frame = await settings(editor);
		await until('draft focused after workbench tab switch', () => focused(frame, nameField));
		assert.equal(await frame.$eval(nameField, field => field.value), 'Hel');
		await page.keyboard.type('per');
		assert.equal(await frame.$eval(nameField, field => field.value), 'Helper');
		for (const [label, key] of commandFields.filter(([, key]) => key in helper)) {
			await page.keyboard.press('Tab');
			assert.ok(await focused(frame, field(label)), `${label} focused`);
			await page.keyboard.type(helper[key]);
		}
		await checkForm(frame, helper, helper.name);
		assert.equal(await readBytes(page, file), null, 'no save before Save');
		await clickNamed(frame, 'button', 'Save');
		await until('saved agent focused', () => focused(frame, current));
		await checkRows(frame, [...names, helper.name, 'Add Agent']);
		await checkAgent(frame, helper);
		const before = await stored(page);
		assert.equal(before.commands.length, 1);
		const id = before.commands[0].id;
		assert.match(id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
		assert.deepEqual(before.commands[0], { id, ...helper, enabled: true });
		await noSessions(page, terminals, 'saved');

		assert.ok(await focused(frame, current));
		await page.keyboard.press('Tab');
		assert.equal(await frame.$eval(`${agents} button:focus`, b => b.innerText.trim()), 'Add Agent');
		await page.keyboard.press('Tab');
		assert.ok(await focused(frame, checkbox), 'Helper Enabled focused');
		await page.keyboard.press('Space');
		await until('Space disabled this same agent in the view and file', async () =>
			await frame.$eval(checkbox, box => !box.checked && !box.disabled)
			&& (await stored(page)).commands.some(c => c.id === id && !c.enabled));
		await checkAgent(frame, helper, false);
		await selectAgent(frame, codex.name);
		await checkAgent(frame, codex);
		await clickNamed(frame, 'label', 'Enabled');
		await until('Codex disabled in the view and file', async () =>
			await frame.$eval(checkbox, box => !box.checked && !box.disabled)
			&& (await stored(page)).harnesses.codex?.enabled === false);
		await checkAgent(frame, codex, false);
		const after = await stored(page);
		assert.deepEqual(after.commands, [{ id, ...helper, enabled: false }]);
		assert.deepEqual((await editor.command('_cauldron.readAgentPreferences')).preferences.commands, after.commands);
		await noSessions(page, terminals, 'disabled');
		console.log('draft survived window and tab switches, toggled exact saved ID', id);

		await activeTab(editor, title);
		await page.hover('.tabs-container .tab.active');
		const tabsBefore = await editor.tabs();
		assert.equal(tabsBefore.filter(t => t === other).length, 1);
		const close = await page.$('.tabs-container .tab.active .tab-actions .action-label.codicon-close-small');
		assert.ok(close, 'missing Close on the active tab');
		try {
			assert.ok(await close.evaluate((action, expected) => {
				const tab = action.closest('.tab');
				const selected = document.querySelectorAll('.tabs-container .tab:is(.active,.selected,[aria-selected="true"])');
				return selected.length === 1 && selected[0] === tab
					&& tab.matches('.active.selected[aria-selected="true"]:not(.sticky,.multi-selected,.cannot-close,.close-action-off)')
					&& tab.querySelector('.label-name')?.textContent.trim() === expected
					&& tab.querySelectorAll('.tab-actions .action-label').length === 1
					&& action.matches('[role="button"]') && /^Close(?: \([^()\r\n]+\))?$/.test(action.getAttribute('aria-label') ?? '')
					&& !action.closest('.disabled, [aria-disabled="true"], [inert]')
					&& action.checkVisibility({ opacityProperty: true, visibilityProperty: true });
			}, title), 'require only the non-sticky Settings tab selected, with an enabled visible Close');
			await close.click();
		} finally {
			await close.dispose();
		}
		await until('settings closed', async () => !(await editor.tabs()).includes(title));
		assert.deepEqual((await editor.tabs()).sort(), tabsBefore.filter(t => t !== title).sort());
		await activeTab(editor, other);
		console.log('closed only Cauldron Settings, same Untitled active');
		await editor.reload();
		assert.equal(new URL(page.url()).origin, origin);
		terminals = (await engineOf(page)).cauldron.terminals;
		await gear(editor, title);
		frame = await settings(editor);
		await until('search focused after reload', () => focused(frame, search));
		await checkRows(frame, [...names, helper.name, 'Add Agent']);
		for (const agent of [...adapters, helper]) {
			await selectAgent(frame, agent.name);
			await checkAgent(frame, agent, agent !== codex && agent !== helper);
		}
		assert.deepEqual(await stored(page), after);
		assert.deepEqual((await editor.command('_cauldron.readAgentPreferences')).preferences.commands, after.commands);
		await selectAgent(frame, claude.name);
		await frame.click('button[aria-label="Remove Claude Code"]');
		await until('Claude Code removed', async () => (await stored(page)).harnesses.claude?.removed === true
			&& await frame.$$eval(`${detail} button:enabled`, buttons =>
				buttons.some(b => b.innerText.trim() === 'Restore Claude Code')));
		assert.equal(await frame.$(`${detail} input, ${detail} textarea`), null);
		await clickNamed(frame, 'button', 'Restore Claude Code');
		await until('Claude Code restored', async () => (await stored(page)).harnesses.claude?.removed === false
			&& await frame.$eval(checkbox, box => box.checked && !box.disabled));
		await checkAgent(frame, claude);
		assert.deepEqual((await stored(page)).commands, after.commands);
		await noSessions(page, terminals, 'reloaded');
		console.log('same browser origin and saved ID after reload', id);
	} finally {
		await editor.close();
	}
});

test('stand-in workspace refuses an edit of unreadable settings and keeps the original bytes', { timeout }, async () => {
	const editor = await openPage({ address: '?stand-ins' });
	const { page } = editor;
	try {
		console.log('isolated stand-in storage only, no engine session count', await editor.browser.version());
		const filename = `${standIn}.json`;
		const backup = `${standIn}.corrupt`;
		const bytes = [0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64];
		assert.equal(await readBytes(page, filename), null);
		assert.equal(await readBytes(page, backup), null);
		await page.evaluate(async (name, data) => {
			if (!new URLSearchParams(location.search).has('stand-ins')) throw new Error('Expected the disposable stand-in page');
			const root = await navigator.storage.getDirectory();
			const handle = await root.getFileHandle(name, { create: true });
			const stream = await handle.createWritable();
			try {
				await stream.write(Uint8Array.from(data));
			} catch (error) {
				await stream.abort();
				throw error;
			}
			await stream.close();
		}, filename, bytes);
		await editor.reload();
		await gear(editor, title);
		const frame = await settings(editor);
		const alert = await frame.waitForSelector(`div:has(> ${search}) + [role="alert"]`, { visible: true });
		const message = 'Agent preferences unreadable.';
		assert.equal(await alert.evaluate(e => e.textContent.trim()), message);
		assert.equal(await frame.$$eval(`${agents} button, ${detail}`, nodes => nodes.length), 0);
		const refused = await editor.command('_cauldron.updateAgentPreferences', {
			kind: 'setHarness', id: 'claude', patch: { enabled: false },
		});
		assert.equal(refused.ok, false);
		assert.equal(refused.error, message);
		assert.deepEqual(await readBytes(page, filename), bytes);
		assert.equal(await readBytes(page, backup), null);
		assert.equal(await page.$$eval('.terminal-wrapper', nodes => nodes.length), 0);
		console.log(message, 'refusal preserved all six bytes');
	} finally {
		await editor.close();
	}
});
