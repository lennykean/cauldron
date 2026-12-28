// Two agent terminals in a real project. The stand-in speaks to Cauldron's MCP server and needs no model.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';
import { engineOf, finished, run } from '../../tests/story/containers.ts';
import { screen, screenWith, state } from '../../tests/story/agents-panel.ts';

const AGENT = `#!/usr/local/bin/node
const fs = require('node:fs');
const say = (state) => process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\');
const config = process.argv.map((one) => one.replace('--mcp-config=', '')).find((one) => one.startsWith('{"mcpServers"'));
async function call(name, args = {}) {
  if (!config) return 'It has not got the address of the editor';
  const { url, headers } = JSON.parse(config).mcpServers.cauldron;
  headers.Authorization = headers.Authorization.replace('\${CAULDRON_EDITOR_TOKEN}', process.env.CAULDRON_EDITOR_TOKEN);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return (await fetch(url, { method: 'POST', body, headers })).text();
}
say('idle');
console.log('This is a stand-in for Claude Code, and it needs no account. It is ready');
(async () => {
  let before = '';
  for await (const line of require('node:readline').createInterface({ input: process.stdin, output: process.stdout })) {
    if (line.endsWith('\\\\')) { before += line.slice(0, -1) + ' // '; continue; }
    const all = before + line;
    before = '';
    say('working');
    const [, name, wait] = /^show (\\w+)( later)?$/.exec(all) ?? [];
    if (wait) {
      console.log('waiting to point');
      while (!fs.existsSync('/tmp/point-' + name)) await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (name) console.log(await call('show_marks', JSON.parse(fs.readFileSync('/tmp/' + name + '.json', 'utf8'))));
    else console.log('you said ' + all);
    await new Promise((resolve) => setTimeout(resolve, 600));
    say('done');
  }
})();
`;

const box = '.cauldron-mark';
const field = box + ' input';
const row = '.cauldron-agents .session';
const panel = '.cauldron-agents > .marks';
const next = ' button[aria-label="Next Mark"]';
const terminal = '.cauldron-agents .terminal-wrapper.active';
const EVIL = '[run](command:workbench.action.closeActiveEditor) <img src=x onerror="window.top.gate=1"> **bold** ![i](https://evil.invalid/leak.png) [site](https://evil.invalid/) $(trash)';
const LONG = 'This explanation has enough detail to wrap onto more than one line inside the box so the person can read all of it right below the marked line without opening a tooltip.';

test('follow a mark, keep it while a second agent answers and ask the right one about the line', { timeout: 300_000 }, async () => {
	const first = await openPage({ address: '', profile: process.env.TEST_PROFILE });
	let editor = first;
	const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, name + '.png'));
	try {
		const engine = await engineOf(first.page);
		const container = 'store-dev';
		await finished(engine.cauldron.environments.create({ from: { image: 'library/node:24-alpine' }, name: 'store' }));
		await run(engine, container, 'mkdir -p /workspaces/store');
		const write = (file, text, mode = 0o644) => engine.cauldron.files.write({ container }, file, new TextEncoder().encode(text), { mode });
		await write('/usr/local/bin/claude', AGENT, 0o755);
		const cart = 'function one() {\n  const price = 7;\n  const total = price * 2;\n  return total;\n}\n';
		await write('/workspaces/store/cart.js', cart);
		await write('/workspaces/store/!touch owned;.js', 'let a;\n');
		const saveMarks = (name, title, marks) => write(`/tmp/${name}.json`, JSON.stringify({ title, marks }));
		await saveMarks('cart', 'The cart', [{ path: 'cart.js', line: 3, text: 'The total' }, { path: 'cart.js', line: 2, text: 'The price' }]);
		await saveMarks('later', 'Another answer', [{ path: 'cart.js', line: 4, text: 'Last line' }]);
		await saveMarks('same', 'Same session update', [{ path: 'cart.js', line: 4, text: 'Updated line' }]);
		await saveMarks('evil', EVIL, [{ path: 'cart.js', line: 3, text: EVIL }]);
		await saveMarks('bang', 'Bang', [{ path: '!touch owned;.js', line: 1, text: LONG }]);

		editor = await first.openWindow('?project=store');
		const { page } = editor;
		const inlineNotes = () => page.evaluate(() => [...document.querySelectorAll('.monaco-editor .view-line span')].flatMap(one => {
			const text = getComputedStyle(one, '::after').content;
			return text && text !== 'none' && text !== '""' ? [text.slice(1, -1)] : [];
		}));
		const isDone = () => until('the prompt', async () => await state(editor) === 'done', 20_000);
		const ask = async prompt => {
			await editor.command('cauldron.agents.new', 'claude');
			await screenWith(editor, /It is ready/, 45);
			await page.keyboard.type(prompt);
			await editor.press('Enter');
		};
		const tell = async (line, wait = true) => {
			await page.click(terminal);
			await page.keyboard.type(line);
			await editor.press('Enter');
			if (wait) { await sleep(900); await isDone(); }
		};

		// Start a first session that will be ended before reload so later sessions shift their page-local id numbers.
		await editor.command('cauldron.agents.new', 'claude');
		await screenWith(editor, /It is ready/, 45);
		// Background session waits; foreground session sets marks.
		await ask('show later later');
		await screenWith(editor, /waiting to point/, 15);
		await ask('show cart');
		await until('the two marks', async () => (await editor.text(panel)).includes('2 marks in the code'), 30_000);
		await sleep(900);
		await isDone();
		assert.equal(await page.$(field), null, 'no box opens by itself');

		await page.click(panel + next);
		await until('the box below the line', () => page.$(field));
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-agents')), 'the terminal still has the keyboard');
		assert.match(await editor.text(box), /The total.*1 of 2/);
		assert.equal(await page.$eval(field, input => input.placeholder), 'Ask Claude Code');
		await until('panel marks bar hidden while box is open', () => page.$eval(panel, one => !one.classList.contains('there')));
		await until('inline note hidden on the line with the open box', async () => {
			const notes = await inlineNotes();
			return !notes.includes('The total') && notes.includes('The price');
		});

		await page.type(field, 'Why double it?');
		await page.click(box + next);
		await until('the other line', async () => /The price.*2 of 2/.test(await editor.text(box)));
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), 'Next Mark keeps keyboard in box');
		await until('inline note switches to the other line', async () => {
			const notes = await inlineNotes();
			return notes.includes('The total') && !notes.includes('The price');
		});
		await page.evaluate(() => (document.activeElement instanceof HTMLElement) && document.activeElement.blur());
		await page.click(box + ' button[aria-label="Previous Mark"]');
		await until('the draft to come back', async () => (await page.$eval(field, input => input.value)) === 'Why double it?');
		assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Previous Mark', 'Previous Mark keeps keyboard on arrow, never BODY');

		// Background session answers while the box is open: current mark and draft stay put.
		await run(engine, container, 'touch /tmp/point-later');
		await until('both answers', async () => (await page.$$(row + '[data-state="done"]')).length === 2, 60_000);
		assert.equal(await page.$eval(field, input => input.value), 'Why double it?');
		await shot('mark-and-draft');

		// Same session sends new marks while typing in the box: box, text, and keyboard stay.
		await tell('show same later', false);
		await screenWith(editor, /waiting to point/, 15);
		await page.focus(field);
		await page.keyboard.type(' still typing');
		await run(engine, container, 'touch /tmp/point-same');
		await sleep(900);
		await isDone();
		assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), true, 'keyboard stays in box');
		assert.equal(await page.$eval(field, input => input.value), 'Why double it? still typing');
		await shot('typed-in-box');
		// Restore the shorter draft for the prompt guard checks.
		await page.$eval(field, input => { input.value = 'Why double it?'; input.dispatchEvent(new Event('input')); });

		// Guard checks: typed draft, recalled draft, backslash continuation, and deleted draft without Enter block sending; Enter or mere terminal focus allows sending.
		const warning = async () => (await editor.text('.notification-toast')).includes('Unsent input in Claude Code.');
		const screenFlat = async () => (await screen(editor)).replaceAll('\n', '');
		for (const entry of ['typed', 'recalled']) {
			await page.click(terminal);
			if (entry === 'typed') await page.keyboard.type('held draft');
			else await editor.press('ArrowUp');
			await screenWith(editor, /(?:^|\n)(?:> )?held draft$/, 15);
			await page.focus(field);
			await editor.press('Enter');
			await until(entry + ' draft protected', warning);
			assert.equal(await page.$eval(field, input => input.value), 'Why double it?');
			assert.doesNotMatch(await screen(editor), /Why double it/);
			await shot(entry + '-draft');
			await editor.command('notifications.clearAll');
			await until('warning gone', async () => !(await warning()));
			await page.click(terminal);
			await editor.press('Enter');
			await until('only the terminal draft sent', async () =>
				(await screen(editor)).split('you said held draft').length === (entry === 'typed' ? 2 : 3));
			await sleep(900);
			await isDone();
		}

		// Backslash continuation leaves unsent text across a newline.
		await page.click(terminal);
		await page.keyboard.type('half a sentence\\');
		await editor.press('Enter');
		await sleep(400);
		await page.focus(field);
		await editor.press('Enter');
		await until('continuation protected', warning);
		assert.doesNotMatch(await screen(editor), /Why double it/);
		await editor.command('notifications.clearAll');
		await until('warning gone', async () => !(await warning()));
		// Finish the continued prompt so the terminal returns to an empty prompt.
		await page.click(terminal);
		await page.keyboard.type('done');
		await editor.press('Enter');
		await screenWith(editor, /you said half a sentence \/\/ done/, 15);
		await sleep(900);
		await isDone();

		// Typing x then Backspace without Enter still blocks sending (we do not guess from the screen); pressing Enter clears it, and merely focusing the terminal never blocks.
		await page.click(terminal);
		await page.keyboard.type('x');
		await editor.press('Backspace');
		await sleep(200);
		await page.focus(field);
		await editor.press('Enter');
		await until('deleted draft without Enter still protected', warning);
		assert.doesNotMatch(await screen(editor), /Why double it/);
		await editor.command('notifications.clearAll');
		await until('warning gone', async () => !(await warning()));
		await page.click(terminal);
		await editor.press('Enter');
		await sleep(900);
		await isDone();
		// History recall blocks sending (Ctrl+P on macOS; on Linux VS Code binds Ctrl+P to Quick Open, so use ArrowUp), and the persisted draft flag survives a page reload.
		await page.click(terminal);
		if (process.platform === 'darwin') await editor.press('Control', 'p');
		else await editor.press('ArrowUp');
		await sleep(300);
		await page.focus(field);
		await editor.press('Enter');
		await until('recalled history draft protected', warning);
		assert.doesNotMatch(await screen(editor), /Why double it/);
		await editor.command('notifications.clearAll');
		await until('warning gone', async () => !(await warning()));
		// End the first session before reloading so the foreground session gets a lower page-local id after reload.
		await page.click(row + ':first-child .end');
		await until('first agent ended before reload', async () => (await page.$$(row)).length === 2, 15_000);
		await page.reload();
		await until('editor back after reload', () => page.evaluate(() => !!globalThis.editor), 30_000);
		await until('agent row back after reload', async () => await state(editor) === 'done', 30_000);
		await page.click(panel + next);
		await until('box back after reload', () => page.$(field), 15_000);
		await page.focus(field);
		await page.keyboard.type('Why double it?');
		await editor.press('Enter');
		await until('draft still protected after reload', warning);
		await editor.command('notifications.clearAll');
		await until('warning gone', async () => !(await warning()));
		await page.click(terminal);
		await editor.press('Enter');
		await sleep(900);
		await isDone();
		// Clicking the terminal without typing must not count as a draft.
		await page.click(terminal);
		await sleep(200);
		await page.focus(field);
		await editor.press('Enter');
		await until('question sent after Enter', async () => /you said About cart\.js:3: Why double it\?/.test(await screenFlat()), 15_000);
		await until('the question to go', async () => !(await page.$eval(field, input => input.value)));
		await sleep(900);
		await isDone();
		await shot('answer');

		// Closing the box restores inline notes and the panel marks bar.
		await page.click(box + ' button[aria-label="Close"]');
		await until('the box to go', async () => !(await page.$(field)));
		await until('all inline notes back when the box is closed', async () => {
			const notes = await inlineNotes();
			return notes.includes('The total') && notes.includes('The price');
		});
		await until('panel marks bar back', async () => (await page.$eval(panel, one => one.classList.contains('there'))) && (await editor.text(panel)).includes('2 marks in the code'));
		await shot('closed-box');
		assert.equal(await run(engine, container, 'cat /workspaces/store/cart.js'), cart);

		// Busy mark stays (with box, text, and keyboard) when its line changes, is deleted, the file is rewritten, or the file is deleted; then goes on send or close.
		const ephemeral = 'line 1\nconst alpha = 1;\nconst beta = 2;\nline 4\n';
		const openEphemeral = async (file, text) => {
			await write(`/workspaces/store/${file}`, ephemeral);
			await saveMarks('ephemeral', 'Ephemeral', [{ path: file, line: 2, text: 'Watch alpha' }]);
			await tell('show ephemeral');
			await until('ephemeral mark ready', async () => (await page.$eval(panel, one => one.classList.contains('there'))) && (await editor.text(panel)).includes('1 mark in the code'));
			await page.click(panel + next);
			await until('ephemeral box open', async () => (await editor.text(box)).includes('Watch alpha'));
			await page.focus(field);
			await page.keyboard.type(text);
		};
		// 1. Line changes AND two lines are inserted above it while typing -> stale mark keeps moving (2 -> 4) until Enter sends, then drops.
		await openEphemeral('ephemeral1.js', 'line changed question');
		await run(engine, container, "sed -i 's/alpha = 1/alpha = 9/' /workspaces/store/ephemeral1.js");
		await until('editor reloads changed line', async () => (await editor.text('.view-lines')).includes('alpha = 9'), 15_000);
		await run(engine, container, "printf 'top 1\\ntop 2\\n' | cat - /workspaces/store/ephemeral1.js > /tmp/ephemeral1.js && mv /tmp/ephemeral1.js /workspaces/store/ephemeral1.js");
		await until('editor reloads inserted lines above stale mark', async () => (await editor.text('.view-lines')).includes('top 2'), 15_000);
		await sleep(400);
		assert.equal(await page.$eval(field, input => input.value), 'line changed question');
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), 'keyboard stays in box after line change and shift');
		await editor.press('Enter');
		await until('line changed question sent with moved line 4', async () => /you said About ephemeral1\.js:4: line changed question/.test(await screenFlat()), 15_000);
		await sleep(900);
		await isDone();
		await until('stale mark drops after sending', async () => !(await page.$(field)) && !(await page.$eval(panel, one => one.classList.contains('there'))), 10_000);

		// 2. Line deleted while typing -> survives until Close, then drops.
		await openEphemeral('ephemeral2.js', 'line deleted question');
		await run(engine, container, "sed -i '2d' /workspaces/store/ephemeral2.js");
		await until('editor reloads without deleted line', async () => !(await editor.text('.view-lines')).includes('alpha'), 15_000);
		await sleep(400);
		assert.equal(await page.$eval(field, input => input.value), 'line deleted question');
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), 'keyboard stays in box after line delete');
		await page.click(box + ' button[aria-label="Close"]');
		await until('stale mark drops after close on deleted line', async () => !(await page.$(field)) && !(await page.$eval(panel, one => one.classList.contains('there'))), 10_000);

		// 3. File rewritten shorter than the mark (1 line) while typing -> clamps to line 1, survives until Enter sends, then drops.
		await openEphemeral('ephemeral3.js', 'whole rewrite question');
		await write('/workspaces/store/ephemeral3.js', 'only one line');
		await until('editor reloads rewritten file', async () => (await editor.text('.view-lines')).includes('only one line'), 15_000);
		await sleep(400);
		assert.equal(await page.$eval(field, input => input.value), 'whole rewrite question');
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), 'keyboard stays in box after full rewrite');
		await editor.press('Enter');
		await until('whole rewrite question sent at clamped line 1', async () => /you said About ephemeral3\.js:1: whole rewrite question/.test(await screenFlat()), 15_000);
		await sleep(900);
		await isDone();
		await until('stale mark drops after sending on rewritten file', async () => !(await page.$(field)) && !(await page.$eval(panel, one => one.classList.contains('there'))), 10_000);

		// 4. File deleted while typing -> survives until Close, then drops.
		await openEphemeral('ephemeral4.js', 'file deleted question');
		await run(engine, container, 'rm /workspaces/store/ephemeral4.js');
		await sleep(1500);
		assert.equal(await page.$eval(field, input => input.value), 'file deleted question');
		assert.ok(await page.evaluate(() => !!document.activeElement?.closest('.cauldron-mark')), 'keyboard stays in box after file delete');
		await page.click(box + ' button[aria-label="Close"]');
		await until('stale mark drops after close on deleted file', async () => !(await page.$(field)) && !(await page.$eval(panel, one => one.classList.contains('there'))), 10_000);

		// Hover with Markdown image/link/HTML must stay plain text and send zero foreign requests.
		await tell('show evil');
		await page.click(panel + next);
		await until('evil box', async () => (await editor.text(box)).includes('[run](command:'));
		await editor.command('workbench.action.focusActiveEditorGroup');
		await editor.command('cursorTop');
		await editor.command('cursorMove', { to: 'down', value: 2 });
		await editor.command('cursorEnd');
		await editor.start('editor.action.showHover');
		await until('the hover', () => page.$('.monaco-hover:not(.hidden) .hover-contents'), 10_000);
		await sleep(500);
		const hover = await page.evaluate(() => {
			const nodes = [...document.querySelectorAll('.monaco-hover:not(.hidden) .hover-contents')];
			return {
				text: nodes.map(one => one.textContent ?? '').join('\n'),
				imgs: nodes.reduce((sum, one) => sum + one.querySelectorAll('img').length, 0),
				links: nodes.reduce((sum, one) => sum + one.querySelectorAll('a').length, 0),
				strong: nodes.reduce((sum, one) => sum + one.querySelectorAll('strong').length, 0),
				icons: nodes.reduce((sum, one) => sum + one.querySelectorAll('.codicon').length, 0),
				gate: window.top.gate ?? 0,
			};
		});
		assert.deepEqual(editor.requests.filter(one => one.includes('evil')), []);
		assert.deepEqual([hover.imgs, hover.links, hover.strong, hover.icons, hover.gate], [0, 0, 0, 0, 0]);
		assert.ok(hover.text.includes(`1: ${EVIL}`));
		await shot('hover');

		// File name starting with `!` is prefixed with `About ` and long mark text wraps to multiple lines.
		await tell('show bang');
		await until('bang panel ready', async () => (await page.$eval(panel, one => one.classList.contains('there'))));
		await page.click(panel + next);
		await until('bang box', async () => (await editor.text(box)).includes('without opening a tooltip'));
		const textHeight = await page.$eval(`${box} > .text`, one => Math.round(one.getBoundingClientRect().height));
		assert.ok(textHeight > 30, `expected wrapped multi-line mark text, got height ${textHeight}`);
		const overlayZ = await page.$eval('.cauldron-mark-overlay', one => Number(getComputedStyle(one).zIndex));
		assert.ok(overlayZ > 0 && overlayZ < 4, `overlay z-index (${overlayZ}) must sit below sticky scroll (4)`);
		await shot('bang-long');
		await page.focus(field);
		await page.keyboard.type('Safe question');
		await editor.press('Enter');
		await screenWith(editor, /you said About !touch owned;\.js:1: Safe question/, 15);
		await sleep(900);
		await isDone();
		await page.click(box + ' button[aria-label="Close"]');
		await until('bang box closed', async () => !(await page.$(field)));

		// Switching to the earlier background answer in Marks switches to its session.
		await page.click(row + ':not(.shown)');
		await screenWith(editor, /waiting to point/, 15);
		assert.doesNotMatch(await screen(editor), /Why double it/);
		await editor.command('cauldron.marks.focus');
		const other = await until('the other answer', async () => {
			for (const item of await page.$$('.part.panel .monaco-list-row')) {
				if (await item.evaluate(one => one.textContent.includes('Another answer'))) return item;
			}
		});
		await (await other.$('.monaco-tl-twistie')).click();
		await until('its mark', async () => (await editor.text(panel)).includes('1 mark in the code'));
		await shot('other-answer');
		// A replacement extension host can reuse answer and mark numbers, even at the same path.
		await page.click(panel + next);
		await until('cart.js mark open', () => page.$(field));
		const mark = { answer: 1, number: 1, agent: 'Claude Code', at: 1, count: 1, line: 2, text: 'price', file: 'cart.js', path: '/workspaces/store/cart.js' };
		const show = session => editor.command('_cauldron.showMark', { ...mark, session }, [1]);
		await show('first project');
		await page.type(field, 'Only in the first project');
		await show('second project');
		assert.equal(await page.$eval(field, input => input.value), '');
		await show('first project');
		assert.equal(await page.$eval(field, input => input.value), 'Only in the first project');
	} catch (error) {
		await shot('failed');
		const rows = await editor.page.$$eval(row, list => list.map(one => `${one.dataset.state}:${one.className}:${one.textContent}`)).catch(String);
		console.error('FAILED:', error);
		console.error('ROWS:', rows);
		console.error('SCREEN:', await screen(editor).catch(String), editor.log.slice(-8));
		throw error;
	} finally {
		await first.close();
	}
});
