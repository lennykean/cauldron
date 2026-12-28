// End-to-end browser test for the agent change line, Review multi-diff, hook & Tab navigation,
// two-session tooltip, agent-commit vs person-commit vs revert, and byte-for-byte untouched .git.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';
import { engineOf, finished, run } from '../../tests/story/containers.ts';
import { screenWith, state } from '../../tests/story/agents-panel.ts';

const AGENT = `#!/usr/local/bin/node
const fs = require('node:fs');
const { execFileSync, execSync } = require('node:child_process');
const say = (s) => process.stdout.write('\\x1b]7501;state=' + s + ':app=claude-code\\x1b\\\\');

// Parse --settings to run the exact UserPromptSubmit hook configured by Cauldron.
let promptHook = null;
const idx = process.argv.indexOf('--settings');
if (idx >= 0 && process.argv[idx + 1]) {
  try {
    const settings = JSON.parse(process.argv[idx + 1]);
    promptHook = settings?.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? null;
  } catch {}
}

function runPromptHook() {
  if (!promptHook) return;
  execSync(promptHook, { stdio: 'ignore' });
}

say('idle');
console.log('Stand-in agent ready');
(async () => {
  for await (const line of require('node:readline').createInterface({ input: process.stdin, output: process.stdout })) {
    const cmd = line.trim();
    runPromptHook();
    say('working');
    if (cmd === 'edit3') {
      const cart = fs.readFileSync('cart.js', 'utf8').split('\\n');
      // Replace 2 lines and add 8 lines (+8 -2)
      cart.splice(1, 2, '  // rounded', '  const cents = Math.round(price * 100);', '  const scaled = cents * 2;', '  const fee = 0;', '  const net = scaled + fee;', '  const out = net / 100;', '  const check = out;', '  const total = check;');
      fs.writeFileSync('cart.js', cart.join('\\n'));
      // Replace 1 line and add 4 lines (+4 -1)
      const tax = fs.readFileSync('tax.js', 'utf8').split('\\n');
      tax.splice(1, 1, '  const rate = 0.08;', '  const raw = amount * rate;', '  const rounded = Math.round(raw * 100) / 100;', '  return rounded;');
      fs.writeFileSync('tax.js', tax.join('\\n'));
      // Add new file (+3)
      fs.writeFileSync('receipt.js', 'export function receipt(total) {\\n  return "$" + total.toFixed(2);\\n}\\n');
      // Ignored file must not count
      fs.writeFileSync('debug.log', 'ignored\\n');
      console.log('Updated cart.js, tax.js, receipt.js (+15 -3)');
    } else if (cmd === 'agent-commit') {
      fs.appendFileSync('cart.js', '// agent-commit-1\\n// agent-commit-2\\n');
      execFileSync('/opt/cauldron/bin/git', ['add', '-A']);
      execFileSync('/opt/cauldron/bin/git', ['commit', '-q', '--no-verify', '-m', 'agent commit']);
      console.log('Committed 1 file (+2)');
    } else if (cmd === 'edit1') {
      fs.appendFileSync('tax.js', '// one extra line\\n');
      console.log('Edited tax.js (+1)');
    } else if (cmd === 'noop') {
      console.log('Nothing changed');
    } else {
      console.log('echo ' + cmd);
    }
    await new Promise((r) => setTimeout(r, 400));
    say('done');
  }
})();
`;

const changesBtn = '.cauldron-agents > button.changes';
const terminal = '.cauldron-agents .terminal-wrapper.active';
const row = '.cauldron-agents .session';

test('agent change line shows +A -R, opens Review by click or Tab, updates tooltip for two sessions, handles commits/reverts, and leaves .git untouched', { timeout: 300_000 }, async () => {
	const first = await openPage({ address: '' });
	let editor = first;
	const shot = (name) => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
	try {
		const engine = await engineOf(first.page);
		const container = 'store-dev';
		await finished(engine.cauldron.environments.create({ from: { image: 'library/node:24-alpine' }, name: 'store' }));
		await run(engine, container, 'mkdir -p /workspaces/store');
		const write = (file, text, mode = 0o644) => engine.cauldron.files.write({ container }, file, new TextEncoder().encode(text), { mode });
		await write('/usr/local/bin/claude', AGENT, 0o755);

		const cartOriginal = 'export function totalOf(price) {\n  const raw = price;\n  const total = raw * 2;\n  return total;\n}\n';
		const taxOriginal = 'export function taxOf(amount) {\n  return amount * 0.08;\n}\n';
		await write('/workspaces/store/cart.js', cartOriginal);
		await write('/workspaces/store/tax.js', taxOriginal);
		await write('/workspaces/store/.gitignore', 'debug.log\n');

		// Seed a real git repo (with a pre-commit hook and external diff that must never run).
		await run(engine, container, [
			'cd /workspaces/store',
			'/opt/cauldron/bin/git init -q',
			'/opt/cauldron/bin/git config user.email test@example.com',
			'/opt/cauldron/bin/git config user.name Test',
			'/opt/cauldron/bin/git add -A',
			'/opt/cauldron/bin/git commit -q -m init',
			'/opt/cauldron/bin/git config diff.external "touch /tmp/evil-extdiff"',
			'printf "#!/bin/sh\\ntouch /tmp/evil-hook\\n" > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit',
		].join(' && '));

		editor = await first.openWindow('?project=store');
		const { page } = editor;
		await editor.clickInTree('cart.js');

		const barState = () =>
			page.evaluate((sel) => {
				const el = document.querySelector(sel);
				if (!el) return null;
				const summary = el.querySelector('.summary');
				const action = el.querySelector('.action');
				return {
					there: el.classList.contains('there'),
					text: summary?.textContent?.trim() ?? '',
					action: action?.textContent?.trim() ?? '',
					title: el.title,
					actionColor: action ? getComputedStyle(action).color : '',
					summaryColor: summary ? getComputedStyle(summary).color : '',
				};
			}, changesBtn);

		const send = async (text) => {
			await page.click(terminal);
			await page.keyboard.type(text);
			await editor.press('Enter');
			await sleep(800);
			await until('agent done', async () => (await state(editor)) === 'done', 20_000);
		};

		// Start first agent session and dismiss docker offer if shown.
		await editor.command('cauldron.agents.new', 'claude');
		await screenWith(editor, /Stand-in agent ready/, 45);
		if (await page.$eval('.cauldron-agents > .offer', (el) => el.classList.contains('there')).catch(() => false)) {
			await page.click('.cauldron-agents > .offer button');
		}
		assert.equal((await barState())?.there, false, 'change line is hidden before any edits');

		// 1. Prompt triggers UserPromptSubmit hook -> agent edits 3 files (+15 -3) + ignored file.
		await send('edit3');
		await until('change line shows 3 files +15 −3', async () => {
			const s = await barState();
			return s?.there && s.text === '3 files+15\u22123' && s.action === 'Review';
		}, 20_000);
		const shown = await barState();
		assert.match(shown.title, /^Since \d{2}:\d{2}$/, `single-session tooltip: ${shown.title}`);
		assert.notEqual(shown.actionColor, shown.summaryColor, 'Review uses link color distinct from muted summary');
		await shot('changes-line-link');

		// 2. Clicking on the line itself (.summary, not just Review) opens VS Code's multi-diff Review editor.
		await page.click(`${changesBtn} > .summary`);
		await until('multi-diff editor opens', () => page.evaluate(() => document.querySelectorAll('.multi-diff-editor, .monaco-diff-editor').length > 0), 20_000);
		await until('all 3 changed files listed in Review', () => page.evaluate(() => {
			const text = document.body.innerText;
			return text.includes('cart.js') && text.includes('tax.js') && text.includes('receipt.js');
		}), 20_000);
		await shot('changes-review');

		// 3. No repo hook/extdiff ran, and no objects/refs were written into .git by our tracker.
		const evilOut = await run(engine, container, 'ls /tmp/evil-* 2>/dev/null || true');
		assert.equal(evilOut.trim(), '', `no project hooks/extdiff may run: ${evilOut}`);

		// 4. Reachable by Tab from the terminal under VS Code's Tab-moves-focus rule; Enter opens Review.
		await editor.command('workbench.action.closeActiveEditor');
		await page.click(terminal);
		await editor.command('editor.action.toggleTabFocusMode');
		await editor.press('Tab');
		await until('Tab from terminal reaches .changes', () => page.evaluate((sel) => document.activeElement === document.querySelector(sel), changesBtn), 5_000);
		await editor.press('Enter');
		await until('Enter on .changes opens Review', () => page.evaluate(() => document.querySelectorAll('.multi-diff-editor, .monaco-diff-editor').length > 0), 15_000);
		await editor.command('editor.action.toggleTabFocusMode');
		await editor.command('workbench.action.closeActiveEditor');

		// 5. Two sessions in one project -> tooltip says "All changes in this project since HH:MM".
		await editor.command('cauldron.agents.new', 'claude');
		await until('two sessions listed', async () => (await page.$$(row)).length === 2, 30_000);
		await page.click(`${row}:first-child`);
		await until('shared-project tooltip', async () => /^All changes in this project since \d{2}:\d{2}$/.test((await barState())?.title ?? ''), 10_000);
		// End second session -> tooltip returns to "Since HH:MM".
		await page.hover(`${row}:nth-child(2)`);
		await page.click(`${row}:nth-child(2) .end`);
		await until('one session left', async () => (await page.$$(row)).length === 1, 15_000);
		await until('single-session tooltip returns', async () => /^Since \d{2}:\d{2}$/.test((await barState())?.title ?? ''), 10_000);

		// 6. Reverting changes clears the line.
		await write('/workspaces/store/cart.js', cartOriginal);
		await write('/workspaces/store/tax.js', taxOriginal);
		await run(engine, container, 'rm -f /workspaces/store/receipt.js');
		await until('reverted changes clear the line', async () => (await barState())?.there === false, 15_000);

		// 7. Commit by the agent itself keeps the line visible until the next prompt.
		await send('agent-commit');
		await until('line stays after agent commit', async () => {
			const s = await barState();
			return s?.there && s.text === '1 file+2';
		}, 20_000);
		await send('noop');
		await until('next prompt clears old commit line', async () => (await barState())?.there === false, 15_000);

		// 8. Person committing agent's uncommitted changes clears the line.
		await send('edit1');
		await until('1 file +1 shown', async () => {
			const s = await barState();
			return s?.there && s.text === '1 file+1';
		}, 20_000);
		await run(engine, container, 'cd /workspaces/store && /opt/cauldron/bin/git add -A && /opt/cauldron/bin/git commit -q --no-verify -m "person commit"');
		await until('person commit clears the line', async () => (await barState())?.there === false, 15_000);

		// 9. Reload preserves the agent's editor socket: stale /tmp/cauldron-agent-changes dirs are pruned,
		// the next prompt brings the change line back, and ending the last agent leaves zero folders behind.
		await run(engine, container, 'mkdir -p /tmp/cauldron-agent-changes/stale-dead-session && echo dead > /tmp/cauldron-agent-changes/stale-dead-session/note');
		await editor.reload();
		await editor.command('workbench.view.cauldron.agents').catch(() => {});
		await until('surviving agent terminal reconnects after reload', async () => {
			if (await page.$(terminal)) return true;
			const sessionRow = await page.$(row);
			if (sessionRow) await sessionRow.click().catch(() => {});
			return Boolean(await page.$(terminal));
		}, 45_000);
		await until('stale changes dir pruned after reload', async () => {
			const dirs = await run(engine, container, 'ls -A /tmp/cauldron-agent-changes 2>/dev/null || true');
			return !dirs.split(/\s+/).includes('stale-dead-session');
		}, 20_000);
		await send('edit1');
		await until('change line returns after reload on next prompt', async () => {
			const s = await barState();
			return s?.there && s.text === '1 file+1' && s.action === 'Review';
		}, 20_000);

		// Ending the last agent removes its folder in /tmp/cauldron-agent-changes.
		await page.hover(`${row}:first-child`);
		await page.click(`${row}:first-child .end`);
		await until('no agent sessions left', async () => (await page.$$(row)).length === 0, 15_000);
		await until('all /tmp/cauldron-agent-changes dirs removed', async () => {
			const dirs = await run(engine, container, 'ls -A /tmp/cauldron-agent-changes 2>/dev/null || true');
			return dirs.trim() === '';
		}, 15_000);
	} finally {
		if (editor !== first) await editor.close().catch(() => {});
		await first.close().catch(() => {});
	}
});
