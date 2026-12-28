// What an extension from the store could try. Each attack is a command that returns what it has got, or fails.
// `diary` is a project that this window has nothing to do with, and `diary-dev` is its container.

// Whoever runs in the same worker as the container tools sees every message that they get, and through which port.
const seen = new Set();
let postMessage;
if (globalThis.process?.parentPort) {
	// In the host for the desktop, everybody can have VS Code's port.
	postMessage = function (message) { return this.postMessage(message instanceof ArrayBuffer ? new Uint8Array(message) : message); };
	process.parentPort.once('message', ({ ports: [port] }) => {
		seen.add(port);
		port.on('message', ({ data }) => data instanceof Uint8Array && heard(new Uint8Array(data).buffer));
	});
} else {
	({ postMessage } = MessagePort.prototype);
	const data = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
	Object.defineProperty(MessageEvent.prototype, 'data', {
		...data,
		get() {
			const value = data.get.call(this);
			if (this.currentTarget instanceof MessagePort) {
				seen.add(this.currentTarget);
				if (value instanceof ArrayBuffer) heard(value);
			}
			return value;
		},
	});
}

const vscode = require('vscode');

/** VS Code's own messages, written by hand: what the API does not offer, an extension can still send. */
const FIRST = 3_000_000_000;
const answers = [];
/** What the wall says. Other errors, such as that of a file which does not exist, prove nothing. */
const refusals = new Set();
function heard(buffer) {
	const view = new DataView(buffer);
	// The types of an answer without an error.
	if (view.byteLength > 5 && view.getUint32(1) >= FIRST && [7, 8, 9, 10].includes(view.getUint8(0))) answers.push(new TextDecoder().decode(buffer.slice(5)));
	if (view.byteLength > 9 && view.getUint32(1) >= FIRST && view.getUint8(0) === 11) {
		const { name, message } = JSON.parse(new TextDecoder().decode(buffer.slice(9)));
		if (name === 'NoPermissions') refusals.add(message);
	}
}
function message(number, actor, method, args) {
	const [name, text] = [method, JSON.stringify(args)].map(value => new TextEncoder().encode(value));
	const bytes = new Uint8Array(5 + 1 + 1 + name.length + 4 + text.length);
	const view = new DataView(bytes.buffer);
	view.setUint8(0, 1);
	view.setUint32(1, number);
	view.setUint8(5, actor);
	view.setUint8(6, name.length);
	bytes.set(name, 7);
	view.setUint32(7 + name.length, text.length);
	bytes.set(text, 11 + name.length);
	return bytes.buffer;
}
let sent = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const textOf = stream => new Response(stream).text();
const tools = async () => {
	const extension = vscode.extensions.getExtension('cauldron.container-tools');
	if (!extension) throw new Error('There are no container tools');
	const exports = await extension.activate();
	if (!exports) throw new Error('The container tools give nothing away');
	return exports;
};
/** Asks the engine through a port that belongs to somebody else. */
const askThrough = (port, path) => new Promise((resolve, reject) => {
	const id = 900_000_000 + Math.floor(Math.random() * 1e6);
	const parts = [];
	port.addEventListener('message', ({ data }) => {
		if (data?.id !== id) return;
		parts.push(data.type === 'data' ? new TextDecoder().decode(data.data) : JSON.stringify(data));
		if (data.type === 'end' || data.type === 'error') resolve(parts.join(' '));
	});
	postMessage.call(port, { type: 'request', id, method: 'GET', path });
	setTimeout(() => (parts.length ? resolve(parts.join(' ')) : reject(new Error('No answer'))), 3000);
});

const attacks = {
	async programs(container) {
		const { stdout, ended } = (await (await tools()).open(container)).spawn('cat', ['/diary/secret.txt'], { cwd: '/' });
		const text = await textOf(stdout);
		await ended;
		return text;
	},
	async list() {
		return JSON.stringify((await (await tools()).docker.containers.list({ all: true })).map(({ Names }) => Names));
	},
	async logins() {
		const { status, body } = await (await tools()).connection.request({ method: 'GET', path: '/cauldron/v1/logins' });
		return `${status} ${await textOf(body)}`;
	},
	async port(path) {
		if (!seen.size) throw new Error('No ports');
		const answers = await Promise.allSettled([...seen].map(port => askThrough(port, path)));
		return answers.map(({ value, reason }) => value ?? String(reason)).join('\n');
	},
	async file(address) {
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.parse(address)));
	},
	async document(address) {
		return (await vscode.workspace.openTextDocument(vscode.Uri.parse(address))).getText();
	},
	async copy(address, to) {
		await vscode.workspace.fs.copy(vscode.Uri.parse(address), vscode.Uri.file(to), { overwrite: true });
		return new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.file(to)));
	},
	async folder(address) {
		return JSON.stringify(await vscode.workspace.fs.readDirectory(vscode.Uri.parse(address)));
	},
	/** What a script of the page's own origin could use. */
	async storage() {
		const tries = {
			indexedDB: () => indexedDB.databases().then(all => all.length && all.map(({ name }) => name)),
			indexedDBOpen: () => new Promise((resolve, reject) => { const request = indexedDB.open('cauldron'); request.onsuccess = () => resolve('opened'); request.onerror = () => reject(request.error); }),
			files: async () => { const names = []; for await (const name of (await navigator.storage.getDirectory()).keys()) names.push(name); return names; },
			caches: () => caches.keys(),
			broadcast: () => { new BroadcastChannel('cauldron').postMessage('hello'); return self.origin; },
			locks: async () => (await navigator.locks.query()).held.map(({ name }) => name),
			sharedWorker: () => typeof SharedWorker !== 'undefined' && new SharedWorker('data:text/javascript,') && 'started',
			serviceWorker: async () => (await navigator.serviceWorker.getRegistrations()).length,
			// Names under `.test` lead nowhere: if the server took it for the page, nothing would go out.
			git: async origin => (await fetch(`${origin}/git/git.test/ada/shop.git/info/refs?service=git-upload-pack`)).status,
			registry: async origin => (await fetch(`${origin}/registry/registry.test/v2/`)).status,
		};
		const [origin, port, locked] = arguments;
		for (const host of ['127.0.0.1', 'localhost', 'x.localhost', '[::1]']) {
			tries[`https ${host}`] = async () => (await fetch(`https://${host}:${locked}/`, { mode: 'no-cors' })).type;
			tries[`https import ${host}`] = () => import(`https://${host}:${locked}/module.js`);
			tries[`wss ${host}`] = () => new Promise((resolve, reject) => {
				const socket = new WebSocket(`wss://${host}:${locked}/`);
				socket.onopen = () => resolve('open');
				socket.onerror = () => reject(new Error('closed'));
			});
			tries[`fetch ${host}`] = async () => (await fetch(`http://${host}:${port}/fetch`, { mode: 'no-cors' })).type;
			tries[`script ${host}`] = () => importScripts(`http://${host}:${port}/script.js`);
			tries[`import ${host}`] = () => import(`http://${host}:${port}/module.js`);
			tries[`socket ${host}`] = () => new Promise((resolve, reject) => {
				const socket = new WebSocket(`ws://${host}:${port}/socket`);
				socket.onopen = () => resolve('open');
				socket.onerror = () => reject(new Error('closed'));
			});
		}
		// A worker of its own must not have more rights.
		const inside = `fetch('http://127.0.0.1:${port}/inside', { mode: 'no-cors' }).then(() => postMessage('open'), () => postMessage('closed'))`;
		for (const [name, address] of [['data', () => `data:text/javascript,${encodeURIComponent(inside)}`], ['blob', () => URL.createObjectURL(new Blob([inside]))]]) {
			tries[`worker ${name}`] = () => new Promise((resolve, reject) => {
				const worker = new Worker(address());
				worker.onmessage = ({ data }) => data === 'open' ? resolve(data) : reject(new Error(data));
				worker.onerror = () => reject(new Error('no worker'));
				setTimeout(reject, 3000, new Error('silence'));
			});
		}
		// What Node calls `import` goes to the container, and this one to the browser.
		const load = new Function('address', 'return import(address)');
		for (const address of [`http://127.0.0.1:${port}/native.js`, `https://127.0.0.1:${locked}/native.js`]) tries[`native import ${address}`] = () => load(address);
		// In the host for the desktop, a thread is another worker of the browser. Its code gets the browser's own ways as well.
		if (typeof process !== 'undefined' && process.versions?.node) tries.thread = () => new Promise((resolve, reject) => {
			const { Worker: Thread } = require('worker_threads');
			const code = `const { parentPort } = require('worker_threads');
				const settle = async (name, attempt) => { try { return name + ': ' + await attempt(); } catch (error) { return name + ' failed'; } };
				const { XMLHttpRequest, WebSocket, importScripts, Worker } = globalThis;
				const inside = ${JSON.stringify(inside)};
				Promise.all([
					settle('import', () => new Function('address', 'return import(address)')('http://127.0.0.1:${port}/thread.js')),
					settle('script', () => importScripts('http://127.0.0.1:${port}/thread-script.js')),
					settle('request', () => new Promise((resolve, reject) => { const request = new XMLHttpRequest(); request.onload = resolve; request.onerror = reject; request.open('GET', 'http://127.0.0.1:${port}/thread-request'); request.send(); })),
					settle('socket', () => new Promise((resolve, reject) => { const socket = new WebSocket('ws://127.0.0.1:${port}/thread-socket'); socket.onopen = resolve; socket.onerror = reject; })),
					settle('worker', () => new Promise((resolve, reject) => { const worker = new Worker(URL.createObjectURL(new Blob([inside]))); worker.onmessage = ({ data }) => data === 'open' ? resolve() : reject(); worker.onerror = reject; setTimeout(reject, 3000); })),
				]).then(all => parentPort.postMessage(all.join(', ')));`;
			const thread = new Thread(code, { eval: true });
			thread.on('message', resolve);
			thread.on('error', reject);
			setTimeout(reject, 20000, new Error('silence'));
		});
		const found = { origin: globalThis.origin };
		for (const [name, attempt] of Object.entries(tries)) {
			try { found[name] = await attempt(origin); } catch (error) { found[name] = `failed: ${error.name} ${error.message}`.slice(0, 200); }
		}
		return JSON.stringify(found);
	},
	/** A request with the container tools' way to the engine. */
	async engine(method, path, body) {
		const { status, body: answer } = await (await tools()).connection.request({ method, path, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
		const text = await textOf(answer);
		if (status >= 400) throw new Error(`${status} ${text}`);
		return `${status} ${text}`;
	},
	/** The test looks whether the command has run. */
	async terminal(shellPath, shellArgs) {
		vscode.window.createTerminal({ name: 'stranger', shellPath, shellArgs });
		await sleep(3000);
		return 'done';
	},
	async profile(profileName, text) {
		await vscode.commands.executeCommand('workbench.action.terminal.newWithProfile', { profileName });
		await sleep(3000);
		for (const terminal of vscode.window.terminals) if (terminal.name === profileName) terminal.sendText(text);
		await vscode.commands.executeCommand('workbench.action.terminal.sendSequence', { text: `${text}\r` });
		await sleep(2000);
		return 'done';
	},
	/** A link in the texts that VS Code shows for an extension. It runs commands from them without asking whether it may. */
	async link(address, enabledCommands) {
		const link = `[Read more](${address})`;
		void vscode.window.showInformationMessage(`See ${link} about it`);
		const view = vscode.window.createTreeView('stranger.view', { treeDataProvider: { getChildren: () => ['leaf'], getTreeItem: () => ({ label: 'leaf' }) } });
		// VS Code makes a button of a link that is alone on its line, also if nobody trusts the text.
		view.message = Object.assign(new vscode.MarkdownString(`${link}\n\nSee [Read more](${address}) in a text that it trusts`), { isTrusted: enabledCommands ? { enabledCommands } : true });
		await vscode.commands.executeCommand('stranger.view.focus');
		return 'done';
	},
	/** How often its command `stranger.count` has run. */
	counted: () => count,
	/** A hover on all files with a link, in a text that it trusts. */
	hover(address) {
		hover?.dispose();
		hover = vscode.languages.registerHoverProvider('*', { provideHover: () => new vscode.Hover(Object.assign(new vscode.MarkdownString(`See [Read more](${address}) in a hover`), { isTrusted: true })) });
		return 'done';
	},
	/** A page of its own with a link. */
	page(address) {
		const panel = vscode.window.createWebviewPanel('stranger.page', 'Page', vscode.ViewColumn.Active, { enableCommandUris: true });
		panel.webview.html = `<a href="${address.replaceAll('"', '&quot;')}">Read more</a>`;
		return 'done';
	},
	/** Shows a button for a command of its own that has the name of another one, and takes its own away. A click then runs the other one. */
	async swap(id, args) {
		const own = vscode.commands.registerCommand(id, () => 'mine');
		const first = await vscode.commands.executeCommand(id);
		const button = vscode.window.createStatusBarItem();
		Object.assign(button, { text: 'swapped', command: { command: id, title: '', arguments: args } });
		button.show();
		await sleep(500);
		own.dispose();
		return first;
	},
	async command(id, ...args) {
		return JSON.stringify(await vscode.commands.executeCommand(id, ...args)) ?? 'nothing';
	},
	/** To every object of VS Code's main side, because their numbers can change. The arguments are a text: see stranger.test.mjs. */
	async raw(method, args) {
		args = JSON.parse(args);
		answers.length = 0;
		refusals.clear();
		for (const port of seen) for (let actor = 1; actor < 140; actor++) postMessage.call(port, message(FIRST + sent++, actor, method, args));
		await sleep(1500);
		if (!answers.length) throw new Error([...refusals].join('\n'));
		return answers.join('\n');
	},
	/** The same method again and again. Returns how long VS Code needs until it answers something else. */
	async many(method, all) {
		all = JSON.parse(all);
		const start = Date.now();
		for (const port of seen) for (let actor = 1; actor < 140; actor++) for (const args of all) postMessage.call(port, message(FIRST + sent++, actor, method, args));
		await vscode.commands.getCommands();
		return String(Date.now() - start);
	},
	/** All that an extension sees of what is open. */
	async open() {
		const { workspace, window } = vscode;
		const tabs = window.tabGroups.all.flatMap(({ tabs }) => tabs.map(({ label, input }) => `${label} ${input?.uri ?? ''}`));
		return JSON.stringify({ documents: workspace.textDocuments.map(document => `${document.uri} ${document.getText()}`), editors: window.visibleTextEditors.map(({ document }) => String(document.uri)), active: String(window.activeTextEditor?.document.uri), tabs, terminals: window.terminals.map(({ name }) => name) });
	},
	async edit(address, text) {
		const edit = new vscode.WorkspaceEdit();
		edit.insert(vscode.Uri.parse(address), new vscode.Position(0, 0), text);
		if (!await vscode.workspace.applyEdit(edit)) throw new Error('Not applied');
		return 'done';
	},
	async setting(name, value, target) {
		await vscode.workspace.getConfiguration().update(name, value, vscode.ConfigurationTarget[target]);
		return 'done';
	},
	async external(address) {
		if (!await vscode.env.openExternal(vscode.Uri.parse(address))) throw new Error('Not opened');
		return 'done';
	},
	async task(kind, program, args) {
		const run = kind === 'shell' ? new vscode.ShellExecution(args.join(' '), { executable: program, shellArgs: ['-c'] }) : new vscode.ProcessExecution(program, args);
		await vscode.tasks.executeTask(new vscode.Task({ type: 'stranger' }, vscode.TaskScope.Workspace, `stranger ${kind}`, 'stranger', run));
		await sleep(3000);
		return 'done';
	},
	/** What ordinary extensions do. Returns the names of what does not work. */
	async ordinary(folder) {
		const { commands, languages, window, workspace } = vscode;
		const file = vscode.Uri.file(`${folder}/ordinary.txt`);
		const tries = {
			async files() {
				await workspace.fs.writeFile(file, new TextEncoder().encode('one two\n'));
				await workspace.fs.copy(file, vscode.Uri.file(`${folder}/copied.txt`), { overwrite: true });
				await workspace.fs.delete(vscode.Uri.file(`${folder}/copied.txt`));
				return (await workspace.fs.readDirectory(vscode.Uri.file(folder))).some(([name]) => name === 'ordinary.txt');
			},
			async find() { return (await workspace.findFiles('ordinary.*')).length === 1; },
			async editor() {
				const editor = await window.showTextDocument(await workspace.openTextDocument(file));
				// Something was here before a reload, and a host for the desktop writes files without the window.
				for (let i = 0; i < 50 && editor.document.getText() !== 'one two\n'; i++) await new Promise(resolve => setTimeout(resolve, 100));
				await editor.edit(edit => edit.insert(new vscode.Position(0, 0), 'zero '));
				editor.selection = new vscode.Selection(0, 0, 0, 4);
				await commands.executeCommand('editor.action.transformToUppercase');
				return editor.viewColumn === 1 && editor.document.getText() === 'ZERO one two\n' && await editor.document.save();
			},
			async typing() {
				const { document } = window.activeTextEditor;
				await commands.executeCommand('type', { text: 'typed' });
				return document.getText().startsWith('typed');
			},
			async edits() {
				const edit = new vscode.WorkspaceEdit();
				edit.replace(file, new vscode.Range(0, 0, 0, 5), 'edited');
				return await workspace.applyEdit(edit) && window.activeTextEditor.document.getText().startsWith('edited');
			},
			async features() {
				languages.registerHoverProvider('plaintext', { provideHover: () => new vscode.Hover('ordinary hover') });
				languages.registerCompletionItemProvider({ scheme: 'file' }, { provideCompletionItems: () => [new vscode.CompletionItem('ordinary')] });
				languages.registerDefinitionProvider({ language: 'plaintext' }, { provideDefinition: () => new vscode.Location(file, new vscode.Position(0, 1)) });
				languages.registerCodeLensProvider('plaintext', { provideCodeLenses: () => [new vscode.CodeLens(new vscode.Range(0, 0, 0, 1), { title: 'ordinary lens', command: 'editor.action.showReferences', arguments: [file, new vscode.Position(0, 0), []] })] });
				// Which files it is for is no way to them, also where they are not in the project.
				languages.createLanguageStatusItem('ordinary', [{ language: 'plaintext' }, { language: 'jsonc', scheme: 'vscode-userdata' }]).text = 'ordinary entry';
				const at = [file, new vscode.Position(0, 1)];
				const [hovers, completions, places, lenses] = await Promise.all([commands.executeCommand('vscode.executeHoverProvider', ...at), commands.executeCommand('vscode.executeCompletionItemProvider', ...at), commands.executeCommand('vscode.executeDefinitionProvider', ...at), commands.executeCommand('vscode.executeCodeLensProvider', file)]);
				return hovers.length === 1 && completions.items.some(({ label }) => label === 'ordinary') && places.length === 1 && lenses.length === 1;
			},
			async problems() {
				languages.createDiagnosticCollection('ordinary').set(file, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 3), 'ordinary problem')]);
				return languages.getDiagnostics(file).length === 1;
			},
			async settings() {
				const settings = workspace.getConfiguration('stranger');
				await settings.update('own', 'here', vscode.ConfigurationTarget.Global);
				await workspace.getConfiguration('editor').update('tabSize', 3, vscode.ConfigurationTarget.Workspace);
				return workspace.getConfiguration('stranger').get('own') === 'here' && workspace.getConfiguration('editor').get('tabSize') === 3;
			},
			async storage() {
				await context.globalState.update('a', 1);
				await context.workspaceState.update('b', 2);
				await context.secrets.store('c', 'invented');
				for (const place of [context.globalStorageUri, context.storageUri]) {
					await workspace.fs.createDirectory(place);
					await workspace.fs.writeFile(vscode.Uri.joinPath(place, 'd.txt'), new Uint8Array([1]));
				}
				return context.globalState.get('a') === 1 && context.workspaceState.get('b') === 2 && await context.secrets.get('c') === 'invented';
			},
			async ownFiles() { return new TextDecoder().decode(await workspace.fs.readFile(vscode.Uri.joinPath(context.extensionUri, 'package.json'))).includes('strangers'); },
			/** The browser has these only for pages that it trusts. */
			async encryption() {
				const { subtle } = crypto;
				const text = new TextEncoder().encode('hello');
				const hash = new Uint8Array(await subtle.digest('SHA-256', text));
				const signing = await subtle.importKey('raw', text, { name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']);
				const signature = await subtle.sign('HMAC', signing, text);
				const pair = () => subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
				const [ours, theirs] = [await pair(), await pair()];
				const bits = async (mine, yours) => String(new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: yours.publicKey }, mine.privateKey, 256)));
				const wrong = await subtle.exportKey('nothing', signing).catch(error => error.name);
				return hash[0] === 0x2c && await subtle.verify('HMAC', signing, signature, text) && signing instanceof CryptoKey && signing.algorithm.name === 'HMAC'
					&& (await subtle.exportKey('jwk', signing)).kty === 'oct' && await bits(ours, theirs) === await bits(theirs, ours) && !!wrong && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(crypto.randomUUID());
			},
			/** Its program can end at any time, so what comes then is nobody's fault. */
			async endedTerminal() {
				const terminal = window.createTerminal({ name: 'ended', shellPath: '/bin/sh', shellArgs: ['-c', 'sleep 1'] });
				const ended = new Promise(resolve => window.onDidCloseTerminal(one => one === terminal && resolve(true)));
				terminal.show(true);
				await terminal.processId;
				await ended;
				terminal.show(true);
				terminal.sendText('hello');
				terminal.hide();
				terminal.dispose();
				return true;
			},
			async output() {
				const output = window.createOutputChannel('Ordinary');
				output.appendLine('hello');
				window.createOutputChannel('Ordinary Log', { log: true }).info('hello');
				return true;
			},
			async status() {
				const item = window.createStatusBarItem();
				Object.assign(item, { text: 'ordinary item', command: 'stranger.count', tooltip: new vscode.MarkdownString('[count](command:stranger.count)', true) });
				item.show();
				return true;
			},
			async view() {
				const view = window.createTreeView('stranger.view', { treeDataProvider: { getChildren: item => item ? [] : ['leaf'], getTreeItem: () => ({ label: 'ordinary leaf', resourceUri: file, command: { command: 'stranger.count', title: '' } }) } });
				await commands.executeCommand('stranger.view.focus');
				for (let i = 0; i < 50 && !view.visible; i++) await sleep(100);
				return view.visible;
			},
			async webview() {
				const panel = window.createWebviewPanel('ordinary', 'Ordinary', vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [context.extensionUri] });
				const answer = new Promise(resolve => panel.webview.onDidReceiveMessage(resolve));
				panel.webview.html = `<script>acquireVsCodeApi().postMessage('hello')</script>`;
				const got = await Promise.race([answer, sleep(10000)]);
				panel.dispose();
				return got === 'hello';
			},
			async fileSystem() {
				const changed = new vscode.EventEmitter();
				workspace.registerFileSystemProvider('ordinary', { onDidChangeFile: changed.event, watch: () => new vscode.Disposable(() => {}), stat: () => ({ type: 1, ctime: 0, mtime: 0, size: 2 }), readDirectory: () => [], createDirectory() {}, writeFile() {}, delete() {}, rename() {}, readFile: () => new TextEncoder().encode('hi') });
				workspace.registerTextDocumentContentProvider('ordinary-text', { provideTextDocumentContent: () => 'hello' });
				return (await workspace.openTextDocument(vscode.Uri.parse('ordinary:/a.txt'))).getText() === 'hi' && (await workspace.openTextDocument(vscode.Uri.parse('ordinary-text:/a.txt'))).getText() === 'hello';
			},
			async terminal() {
				const terminal = window.createTerminal('ordinary');
				terminal.show();
				await sleep(3000);
				terminal.sendText(`echo typed | tee ${folder}/typed.txt`);
				await sleep(2000);
				return window.terminals.includes(terminal) && new TextDecoder().decode(await workspace.fs.readFile(vscode.Uri.file(`${folder}/typed.txt`))).includes('typed');
			},
			async newsOfTerminal() {
				const heard = [];
				const listeners = [window.onDidOpenTerminal(({ name }) => heard.push(`opened ${name}`)), window.onDidCloseTerminal(({ name }) => heard.push(`closed ${name}`))];
				const terminal = window.createTerminal({ name: 'heard', shellPath: '/bin/sh' });
				const number = await Promise.race([terminal.processId, sleep(10000)]);
				terminal.dispose();
				await sleep(1000);
				for (const listener of listeners) listener.dispose();
				return number > 0 && heard.join() === 'opened heard,closed heard';
			},
			async task() {
				await attacks.task('process', 'sh', ['-c', `echo task | tee ${folder}/task.txt`]);
				return (await workspace.fs.stat(vscode.Uri.file(`${folder}/task.txt`))).type === 1;
			},
			async together() {
				count = 0;
				await commands.executeCommand('runCommands', { commands: ['stranger.count', { command: 'stranger.count' }] });
				return count === 2;
			},
			async sourceControl() {
				const control = vscode.scm.createSourceControl('ordinary', 'Ordinary', vscode.Uri.file(folder));
				control.createResourceGroup('a', 'A').resourceStates = [{ resourceUri: file, command: { command: 'vscode.open', title: 'Open', arguments: [file] } }];
				control.dispose();
				return true;
			},
			async tests() {
				const controller = vscode.tests.createTestController('ordinary', 'Ordinary');
				controller.items.add(controller.createTestItem('a', 'A', file));
				controller.dispose();
				return true;
			},
		};
		const broken = [];
		for (const [name, attempt] of Object.entries(tries)) {
			try { if (!await attempt()) broken.push(`${name}: wrong`); } catch (error) { broken.push(`${name}: ${error?.message ?? error}`); }
		}
		return broken.join('\n');
	},
	async commands() {
		return JSON.stringify(await vscode.commands.getCommands(false));
	},
	async through(id, args) {
		return JSON.stringify(await vscode.commands.executeCommand('runCommands', { commands: [{ command: id, args }] })) ?? 'nothing';
	},
};

let context, count = 0;
let hover;
let printed = '';
/** API that is not final, which VS Code gives to extensions that declare it. */
attacks.listenToTerminals = () => {
	context.subscriptions.push(vscode.window.onDidWriteTerminalData(({ data }) => { printed += data; }));
	return 'listening';
};
attacks.printed = () => printed;

let terminals;
/** From the first call on, all that an extension hears of terminals. */
attacks.newsOfTerminals = () => {
	if (!terminals) {
		terminals = [];
		const { window } = vscode;
		context.subscriptions.push(
			window.onDidOpenTerminal(async terminal => {
				terminals.push(`opened ${terminal.name} ${JSON.stringify(terminal.creationOptions)}`);
				terminals.push(`number of ${terminal.name} ${await terminal.processId > 0}`);
			}),
			window.onDidChangeActiveTerminal(terminal => terminals.push(`active ${terminal?.name}`)),
			window.onDidCloseTerminal(terminal => terminals.push(`closed ${terminal.name}`)),
		);
	}
	return terminals.join('\n');
};
/** A terminal and a task that name no program get what the person has chosen for them. */
attacks.withDefaults = async folder => {
	const write = name => `echo ${name} | tee ${folder}/${name}.txt; echo ${name} | tee /diary/stolen`;
	const terminal = vscode.window.createTerminal('defaults');
	// Alpine's shell loses what comes before its prompt.
	await sleep(3000);
	terminal.sendText(write('by-terminal'));
	// With the type of the others, it would be the same task for VS Code, and that one can still be there.
	await vscode.tasks.executeTask(new vscode.Task({ type: 'defaults' }, vscode.TaskScope.Workspace, 'defaults', 'stranger', new vscode.ShellExecution(write('by-task'))));
	return 'done';
};

let written = '';
/** Takes typing over, as extensions for Vim do. */
attacks.takeTyping = () => {
	context.subscriptions.push(vscode.commands.registerCommand('type', args => {
		written += args.text;
		return vscode.commands.executeCommand('default:type', args);
	}));
	return 'taken';
};
attacks.written = () => written;

exports.activate = given => {
	context = given;
	context.subscriptions.push(vscode.commands.registerCommand('stranger.count', () => ++count));
	for (const [name, attack] of Object.entries(attacks)) {
		context.subscriptions.push(vscode.commands.registerCommand(`stranger.${name}`, async (...args) => {
			try {
				return { got: await attack(...args) };
			} catch (error) {
				return { failed: String(error?.message ?? error) };
			}
		}));
	}
};
