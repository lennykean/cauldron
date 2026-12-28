// Agent mark hovers must stay plain text: no Markdown links, images, HTML, or icons.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { openPage, sleep, until } from './harness.mjs';
import { engineOf, finished, run } from '../../tests/story/containers.ts';
import { screenWith, state } from '../../tests/story/agents-panel.ts';

const AGENT = `#!/usr/local/bin/node
const fs = require('node:fs');
const say = (state) => process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\');
const config = process.argv.map((one) => one.replace('--mcp-config=', '')).find((one) => one.startsWith('{"mcpServers"'));
async function call(name, args = {}) {
  const { url, headers } = JSON.parse(config).mcpServers.cauldron;
  headers.Authorization = headers.Authorization.replace('\${CAULDRON_EDITOR_TOKEN}', process.env.CAULDRON_EDITOR_TOKEN);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const text = await (await fetch(url, { method: 'POST', body, headers })).text();
  return /"isError":true/.test(text) ? 'REFUSED ' + text : 'shown';
}
say('idle');
console.log('This is a stand-in for Claude Code. It is ready');
(async () => {
  for await (const line of require('node:readline').createInterface({ input: process.stdin, output: process.stdout })) {
    say('working');
    if (line === 'show evil') console.log(await call('show_marks', JSON.parse(fs.readFileSync('/tmp/evil.json', 'utf8'))));
    await new Promise((resolve) => setTimeout(resolve, 600));
    say('done');
  }
})();
`;

const panel = '.cauldron-agents > .marks';
const terminal = '.cauldron-agents .terminal-wrapper.active';
const CASES = [
	{
		line: 2,
		input: '[run](command:workbench.action.closeActiveEditor) <img src=x onerror="window.top.gate=1"> **bold** ![i](https://evil.invalid/leak.png) [site](https://evil.invalid/) $(trash)',
		expected: '[run](command:workbench.action.closeActiveEditor) <img src=x onerror="window.top.gate=1"> **bold** ![i](https://evil.invalid/leak.png) [site](https://evil.invalid/) $(trash)',
	},
	{
		line: 3,
		input: 'https://evil.invalid/bare www.evil.invalid/page <https://evil.invalid/angle> <command:workbench.action.closeActiveEditor> &lt;img src=x&gt; first line\nsecond line',
		// show_marks collapses whitespace with oneLine(), so the two lines arrive separated by one space.
		expected: 'https://evil.invalid/bare www.evil.invalid/page <https://evil.invalid/angle> <command:workbench.action.closeActiveEditor> &lt;img src=x&gt; first line second line',
	},
];

test('mark hover renders agent text as plain text without loading images or links', { timeout: 240_000 }, async t => {
	const first = await openPage({ address: '', profile: process.env.TEST_PROFILE });
	let editor = first;
	const shot = name => process.env.SHOTS && editor.screenshot(path.join(process.env.SHOTS, `${name}.png`));
	try {
		const engine = await engineOf(first.page);
		const container = 'store-dev';
		await finished(engine.cauldron.environments.create({ from: { image: 'library/node:24-alpine' }, name: 'store' }));
		await run(engine, container, 'mkdir -p /workspaces/store');
		const write = (file, text, mode = 0o644) => engine.cauldron.files.write({ container }, file, new TextEncoder().encode(text), { mode });
		await write('/usr/local/bin/claude', AGENT, 0o755);
		await write('/workspaces/store/cart.js', 'function one() {\n  const price = 7;\n  const total = price * 2;\n  return total;\n}\n');
		await write('/tmp/evil.json', JSON.stringify({
			title: CASES[0].input,
			marks: CASES.map(({ line, input }) => ({ path: 'cart.js', line, text: input })),
		}));

		editor = await first.openWindow('?project=store');
		const { page } = editor;
		await editor.command('cauldron.agents.new', 'claude');
		await screenWith(editor, /It is ready/, 45);
		await page.click(terminal);
		await page.keyboard.type('show evil');
		await editor.press('Enter');
		await until('the marks', async () => (await editor.text(panel)).includes(`${CASES.length} marks in the code`), 30_000);
		await until('the prompt', async () => await state(editor) === 'done', 20_000);

		await page.click(`${panel} button[aria-label="Next Mark"]`);
		await until('cart.js open', async () => (await editor.text('.view-lines')).includes('const total = price * 2;'), 15_000);
		for (const [index, { line, expected }] of CASES.entries()) {
			const number = index + 1;
			await editor.command('workbench.action.focusActiveEditorGroup');
			await editor.command('cursorTop');
			await editor.command('cursorMove', { to: 'down', value: line - 1 });
			await editor.command('cursorEnd');
			await editor.start('editor.action.showHover');
			await until(`hover ${number}`, () => page.evaluate((prefix) =>
				[...document.querySelectorAll('.monaco-hover:not(.hidden) .hover-contents')].some(one => (one.textContent ?? '').includes(prefix)), `${number}:`), 10_000);
			await sleep(400);
			const details = await page.evaluate(() => {
				const nodes = [...document.querySelectorAll('.monaco-hover:not(.hidden) .hover-contents')];
				return {
					text: nodes.map(one => one.textContent ?? '').join('\n'),
					html: nodes.map(one => one.innerHTML).join('|').slice(0, 900),
					imgs: nodes.reduce((sum, one) => sum + one.querySelectorAll('img').length, 0),
					links: nodes.reduce((sum, one) => sum + one.querySelectorAll('a').length, 0),
					strong: nodes.reduce((sum, one) => sum + one.querySelectorAll('strong').length, 0),
					icons: nodes.reduce((sum, one) => sum + one.querySelectorAll('.codicon').length, 0),
					gate: window.top.gate ?? 0,
				};
			});
			const evilRequests = editor.requests.filter(one => one.includes('evil'));
			t.diagnostic(JSON.stringify({ number, evilRequests, ...details }));
			await shot(`hover-${number}`);
			assert.deepEqual(evilRequests, [], `hover ${number} must not request foreign URLs`);
			assert.equal(details.imgs, 0, `hover ${number} must not render img elements`);
			assert.equal(details.links, 0, `hover ${number} must not render links`);
			assert.equal(details.strong, 0, `hover ${number} must not render markdown emphasis`);
			assert.equal(details.icons, 0, `hover ${number} must not render codicon markup`);
			assert.equal(details.gate, 0, `hover ${number} must not execute scripts`);
			assert.ok(details.text.includes(`${number}: ${expected}`), `expected literal mark ${number} text in hover, got: ${details.text}`);
			await editor.press('Escape');
		}
	} catch (error) {
		await shot('failed');
		throw error;
	} finally {
		await first.close();
	}
});
