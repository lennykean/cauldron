// A stand-in for a container: files in memory, search over them, and a terminal that understands a few commands.
// It runs in VS Code's extension host, like the real container tools will. There is no VS Code server.
const vscode = require('vscode');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// --- files -----------------------------------------------------------------------------------------------------

class MemoryFiles {
	constructor() {
		this.root = this.newFolder();
		this.changed = new vscode.EventEmitter();
		this.onDidChangeFile = this.changed.event;
	}
	newFolder() {
		return { type: vscode.FileType.Directory, ctime: Date.now(), mtime: Date.now(), size: 0, entries: new Map() };
	}
	find(uri) {
		let node = this.root;
		for (const name of uri.path.split('/').filter(Boolean)) {
			node = node?.entries?.get(name);
		}
		return node;
	}
	get(uri) {
		const node = this.find(uri);
		if (!node) { throw vscode.FileSystemError.FileNotFound(uri); }
		return node;
	}
	parent(uri) {
		const at = uri.path.lastIndexOf('/');
		const folder = this.get(uri.with({ path: uri.path.slice(0, at) || '/' }));
		if (!folder.entries) { throw vscode.FileSystemError.FileNotADirectory(uri); }
		return [folder, uri.path.slice(at + 1)];
	}
	tell(type, uri) {
		this.changed.fire([{ type, uri }]);
	}

	// vscode.FileSystemProvider
	watch() { return new vscode.Disposable(() => { }); }
	stat(uri) { return this.get(uri); }
	readDirectory(uri) {
		const node = this.get(uri);
		if (!node.entries) { throw vscode.FileSystemError.FileNotADirectory(uri); }
		return [...node.entries].map(([name, n]) => [name, n.type]);
	}
	createDirectory(uri) {
		const [folder, name] = this.parent(uri);
		if (folder.entries.has(name)) { throw vscode.FileSystemError.FileExists(uri); }
		folder.entries.set(name, this.newFolder());
		this.tell(vscode.FileChangeType.Created, uri);
	}
	readFile(uri) {
		const node = this.get(uri);
		if (node.entries) { throw vscode.FileSystemError.FileIsADirectory(uri); }
		return node.data;
	}
	writeFile(uri, data, { create, overwrite }) {
		const [folder, name] = this.parent(uri);
		const old = folder.entries.get(name);
		if (old?.entries) { throw vscode.FileSystemError.FileIsADirectory(uri); }
		if (!old && !create) { throw vscode.FileSystemError.FileNotFound(uri); }
		if (old && create && !overwrite) { throw vscode.FileSystemError.FileExists(uri); }
		folder.entries.set(name, { type: vscode.FileType.File, ctime: old?.ctime ?? Date.now(), mtime: Date.now(), size: data.byteLength, data });
		this.tell(old ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri);
	}
	delete(uri) {
		const [folder, name] = this.parent(uri);
		if (!folder.entries.delete(name)) { throw vscode.FileSystemError.FileNotFound(uri); }
		this.tell(vscode.FileChangeType.Deleted, uri);
	}
	rename(from, to, { overwrite }) {
		const node = this.get(from);
		if (this.find(to) && !overwrite) { throw vscode.FileSystemError.FileExists(to); }
		const [oldFolder, oldName] = this.parent(from);
		const [newFolder, newName] = this.parent(to);
		oldFolder.entries.delete(oldName);
		newFolder.entries.set(newName, node);
		this.changed.fire([{ type: vscode.FileChangeType.Deleted, uri: from }, { type: vscode.FileChangeType.Created, uri: to }]);
	}

	*walk(uri, node = this.find(uri)) {
		if (!node?.entries) { return; }
		for (const [name, child] of node.entries) {
			const at = vscode.Uri.joinPath(uri, name);
			if (child.entries) { yield* this.walk(at, child); } else { yield [at, child]; }
		}
	}
}

// --- search ----------------------------------------------------------------------------------------------------

function glob(pattern) {
	const text = typeof pattern === 'string' ? pattern : pattern.pattern;
	let out = '';
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '*' && text[i + 1] === '*') { out += '.*'; i += text[i + 2] === '/' ? 2 : 1; }
		else if (c === '*') { out += '[^/]*'; }
		else if (c === '?') { out += '[^/]'; }
		else if (c === '{') { out += '(?:'; }
		else if (c === '}') { out += ')'; }
		else if (c === ',') { out += '|'; }
		else { out += c.replace(/[.+^$()|[\]\\]/g, '\\$&'); }
	}
	return new RegExp(`^(?:${out})(?:/.*)?$`);
}

function* filesIn(files, { folder, includes, excludes }) {
	const wanted = includes.map(glob), unwanted = excludes.map(glob);
	for (const [uri, node] of files.walk(folder)) {
		const path = uri.path.slice(folder.path.length + 1);
		if ((!wanted.length || wanted.some(g => g.test(path))) && !unwanted.some(g => g.test(path))) { yield [uri, node]; }
	}
}

const search = files => ({
	provideFileSearchResults(pattern, options) {
		const letters = [...pattern.toLowerCase()].filter(c => c !== ' ');
		const found = [];
		for (const folder of options.folderOptions) {
			for (const [uri] of filesIn(files, folder)) {
				let at = -1;
				if (letters.every(c => (at = uri.path.toLowerCase().indexOf(c, at + 1)) >= 0)) { found.push(uri); }
			}
		}
		return found.slice(0, options.maxResults);
	},
	provideTextSearchResults(query, options, progress) {
		let source = query.isRegExp ? query.pattern : query.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		if (query.isWordMatch) { source = `\\b(?:${source})\\b`; }
		const expression = new RegExp(source, query.isCaseSensitive ? 'g' : 'gi');
		let count = 0;
		for (const folder of options.folderOptions) {
			for (const [uri, node] of filesIn(files, folder)) {
				const lines = decoder.decode(node.data).split(/\r?\n/);
				for (let line = 0; line < lines.length; line++) {
					const ranges = [...lines[line].matchAll(expression)].filter(m => m[0]).map(m => ({
						sourceRange: new vscode.Range(line, m.index, line, m.index + m[0].length),
						previewRange: new vscode.Range(0, m.index, 0, m.index + m[0].length),
					}));
					if (ranges.length) {
						progress.report(new vscode.TextSearchMatch2(uri, ranges, lines[line]));
						if ((count += ranges.length) >= options.maxResults) { return { limitHit: true }; }
					}
				}
			}
		}
		return { limitHit: false };
	},
});

// --- terminal --------------------------------------------------------------------------------------------------

class FakeShell {
	constructor(files, folder) {
		this.files = files;
		this.cwd = folder;
		this.line = '';
		this.output = new vscode.EventEmitter();
		this.closed = new vscode.EventEmitter();
		this.onDidWrite = this.output.event;
		this.onDidClose = this.closed.event;
	}
	open(size) {
		this.size = size;
		this.print('\x1b[1;36mDemo container\x1b[0m. Not a real shell. Try: ls, cat README.md, echo hi > new.txt, size, help\r\n');
		this.prompt();
	}
	close() { }
	setDimensions(size) { this.size = size; }
	print(text) { this.output.fire(text); }
	prompt() { this.print(`\x1b[32mdemo\x1b[0m:\x1b[34m${this.cwd.path}\x1b[0m$ `); }
	handleInput(data) {
		for (const c of data) {
			if (c === '\r') {
				this.print('\r\n');
				const line = this.line.trim();
				this.line = '';
				try { this.run(line); } catch (e) { this.print(`\x1b[31m${e.message}\x1b[0m\r\n`); }
				if (!this.ended) { this.prompt(); }
			} else if (c === '\x7f') {
				if (this.line) { this.line = this.line.slice(0, -1); this.print('\b \b'); }
			} else if (c === '\x03') {
				this.line = ''; this.print('^C\r\n'); this.prompt();
			} else if (c >= ' ') {
				this.line += c; this.print(c);
			}
		}
	}
	at(path = '.') {
		const parts = [];
		for (const p of (path.startsWith('/') ? path : `${this.cwd.path}/${path}`).split('/')) {
			if (p === '..') { parts.pop(); } else if (p && p !== '.') { parts.push(p); }
		}
		return this.cwd.with({ path: '/' + parts.join('/') });
	}
	run(line) {
		const [, command = '', target] = /^(.*?)(?:\s*>\s*(\S+))?$/.exec(line);
		const [name, ...args] = command.split(/\s+/);
		const text = this.evaluate(name, args);
		if (text === undefined) { return; }
		if (target) {
			this.files.writeFile(this.at(target), encoder.encode(text + '\n'), { create: true, overwrite: true });
		} else {
			this.print(text.replace(/\r?\n/g, '\r\n') + '\r\n');
		}
	}
	evaluate(name, args) {
		switch (name) {
			case '': return undefined;
			case 'ls': return this.files.readDirectory(this.at(args[0])).map(([n, type]) => type === vscode.FileType.Directory ? `\x1b[34m${n}/\x1b[0m` : n).join('  ');
			case 'cat': return decoder.decode(this.files.readFile(this.at(args[0])));
			case 'echo': return args.join(' ');
			case 'pwd': return this.cwd.path;
			case 'size': return `${this.size?.columns} columns, ${this.size?.rows} rows`;
			case 'cd': { const to = this.at(args[0] ?? '/project'); this.files.readDirectory(to); this.cwd = to; return undefined; }
			case 'clear': this.print('\x1b[2J\x1b[3J\x1b[H'); return undefined;
			case 'exit': this.ended = true; this.closed.fire(0); return undefined;
			case 'help': return 'ls, cat, echo, pwd, cd, size, clear, exit. "> file" writes to a file.';
			default: throw new Error(`${name}: command not found`);
		}
	}
}

// --- start -----------------------------------------------------------------------------------------------------

const samples = {
	'README.md': `# Demo container

These files live in memory.

![Logo](logo.svg)

The picture above comes out of the container.

\`\`\`ts
import { add } from './src/math';
\`\`\`
`,
	'logo.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96"><circle cx="48" cy="48" r="44" fill="#3b7dd8"/><path d="M24 40h48l-6 30H30z" fill="#fff"/></svg>\n`,
	'package.json': `{\n  "name": "demo",\n  "version": "1.0.0",\n  "scripts": { "start": "node src/index.js" }\n}\n`,
	'tsconfig.json': `{\n  "compilerOptions": { "strict": true, "target": "ES2022", "module": "ESNext", "moduleResolution": "bundler" }\n}\n`,
	'src/index.ts': `import { add } from './math';\n\nconst total: number = add(1, 2);\nconsole.log(\`total is \${total}\`);\n\nconst wrong: string = 42;\n`,
	'src/math.ts': `/** Adds two numbers. */\nexport function add(a: number, b: number): number {\n\treturn a + b;\n}\n`,
	'styles/site.css': `body {\n\tcolor: #336699;\n\tmargin: 0;\n}\n`,
	'index.html': `<!doctype html>\n<title>Demo</title>\n<link rel="stylesheet" href="styles/site.css">\n<h1>Hello</h1>\n`,
};

exports.activate = context => {
	const files = new MemoryFiles();
	const folder = vscode.Uri.from({ scheme: 'memfs', path: '/project' });
	files.createDirectory(folder);
	for (const [path, text] of Object.entries(samples)) {
		const uri = vscode.Uri.joinPath(folder, path);
		if (path.includes('/')) {
			const sub = vscode.Uri.joinPath(folder, path.split('/')[0]);
			if (!files.find(sub)) { files.createDirectory(sub); }
		}
		files.writeFile(uri, encoder.encode(text), { create: true, overwrite: true });
	}

	const hostId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	let panel;
	let buttonPanel;
	const fillButton = target => {
		let acked = 0;
		target.webview.options = { enableScripts: true };
		target.webview.onDidReceiveMessage(message => {
			if (message === 'click') {
				target.webview.postMessage({ acked: ++acked, hostId });
			}
		});
		target.webview.html = `<!doctype html>
			<button id="go" data-host="${hostId}" style="padding:12px 24px">Build Again</button>
			<p id="clicks">0</p>
			<p id="acked">0</p>
			<script>
				const api = acquireVsCodeApi();
				let local = 0;
				document.getElementById('go').onclick = () => {
					document.getElementById('clicks').textContent = String(++local);
					api.postMessage('click');
				};
				addEventListener('message', ({ data }) => {
					document.getElementById('acked').textContent = String(data.acked);
				});
			</script>`;
	};
	const newShell = () => new FakeShell(files, folder);
	const find = search(files);
	context.subscriptions.push(
		vscode.workspace.registerFileSystemProvider('memfs', files, { isCaseSensitive: true }),
		vscode.workspace.registerFileSearchProvider2('memfs', find),
		vscode.workspace.registerTextSearchProvider2('memfs', find),
		vscode.window.registerTerminalProfileProvider('demo-container.shell', {
			provideTerminalProfile: () => new vscode.TerminalProfile({ name: 'Container shell', pty: newShell() }),
		}),
		vscode.window.registerWebviewPanelSerializer('demo-container.button', {
			async deserializeWebviewPanel(restored) {
				buttonPanel = restored;
				restored.onDidDispose(() => { buttonPanel = undefined; });
				const delay = context.globalState.get('reviveDelay') ?? 0;
				if (delay > 0) { await new Promise(resolve => setTimeout(resolve, delay)); }
				fillButton(restored);
			},
		}),
		vscode.commands.registerCommand('demo-container.openTerminal', () => vscode.window.createTerminal({ name: 'Container shell', pty: newShell() }).show()),

		// For the tests: keep a note in VS Code's storage, add a file, and report what this extension host may do.
		vscode.commands.registerCommand('demo-container.note', async text => {
			if (text) { await context.globalState.update('note', text); }
			return context.globalState.get('note');
		}),
		vscode.commands.registerCommand('demo-container.write', (path, base64) => {
			files.writeFile(vscode.Uri.joinPath(folder, path), Uint8Array.from(atob(base64), c => c.charCodeAt(0)), { create: true, overwrite: true });
		}),
		vscode.commands.registerCommand('demo-container.showPicture', title => {
			panel ??= vscode.window.createWebviewPanel('demo-container.picture', 'Picture', vscode.ViewColumn.One, { enableScripts: true, localResourceRoots: [folder] });
			panel.onDidDispose(() => { panel = undefined; });
			const picture = panel.webview.asWebviewUri(vscode.Uri.joinPath(folder, 'logo.svg'));
			panel.webview.html = `<!doctype html><h1>${title}</h1><img src="${picture}"><p style="height: 3000px">`;
		}),
		vscode.commands.registerCommand('demo-container.showButton', async (delay = 0) => {
			await context.globalState.update('reviveDelay', delay);
			buttonPanel ??= vscode.window.createWebviewPanel('demo-container.button', 'Project', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
			buttonPanel.onDidDispose(() => { buttonPanel = undefined; });
			fillButton(buttonPanel);
			return hostId;
		}),
		vscode.commands.registerCommand('demo-container.showStatic', () => {
			const view = vscode.window.createWebviewPanel('demo-container.static', 'Static', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true });
			view.webview.html = '<!doctype html><h1 id="static">Still here</h1>';
		}),
		vscode.commands.registerCommand('demo-container.report', async () => {
			const attempt = async f => { try { return await f(); } catch (e) { return `blocked: ${e.name}`; } };
			const port = context.messagePassingProtocol;
			return {
				origin: self.origin,
				crossOriginIsolated: self.crossOriginIsolated,
				sharedMemory: typeof SharedArrayBuffer,
				chromeApis: typeof chrome === 'undefined' ? 'none' : Object.keys(chrome).join(','),
				storage: await attempt(() => new Promise((resolve, reject) => { const r = indexedDB.open('x'); r.onsuccess = () => resolve('open'); r.onerror = () => reject(r.error); })),
				files: await attempt(async () => (await navigator.storage.getDirectory(), 'open')),
				port: port ? await new Promise(resolve => {
					const l = port.onDidReceiveMessage(m => { l.dispose(); resolve(m); });
					port.postMessage({ type: 'ping' });
					setTimeout(() => resolve('no answer'), 3000);
				}) : 'no port',
			};
		}),
	);
};
