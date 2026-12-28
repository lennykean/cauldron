// A stand-in for Open VSX, so that tests install extensions as people do, without the network. It has the name of the
// real one: Chrome gets `args` for that. Each extension is a folder with a package.json.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';

const NAME = 'open-vsx.org';
const TYPES = { '.json': 'application/json', '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.wasm': 'application/wasm' };

// On Linux, OpenSSL cannot reopen Node's pipe as /dev/stdout. The Mac's LibreSSL treats '-' as a file name.
const stdout = process.platform === 'linux' ? '-' : '/dev/stdout';

/** A key and a certificate in one text. Nothing is written to a file. */
const makeCertificate = () => execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${NAME}`, '-addext', `subjectAltName=DNS:${NAME}`, '-keyout', stdout, '-out', stdout], { stdio: ['ignore', 'pipe', 'ignore'] });

/** What the store sends for an archive that it has signed: a ZIP file with the signature in it. */
export function sign(pack, privateKey) {
	const folder = fs.mkdtempSync(path.join(tmpdir(), 'cauldron-signature-'));
	fs.writeFileSync(path.join(folder, '.signature.sig'), crypto.sign(null, pack, privateKey));
	return execFileSync('zip', ['-q', '-', '.signature.sig'], { cwd: folder });
}

/**
 * @param {string[]} folders Several with the same ID are its builds, each with another `__target`.
 * `forged` are names of extensions whose archives are not the ones that were signed.
 */
export async function openStore(folders, { forged = [] } = {}) {
	const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
	const extensions = Map.groupBy(folders.map(folder => ({ folder, manifest: JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8')) })), ({ manifest }) => `${manifest.publisher}.${manifest.name}`.toLowerCase());
	/** What was asked for, in order. */
	const requests = [];
	const pem = makeCertificate();
	let isAway = false;
	let held;
	const server = https.createServer({ key: pem, cert: pem }, async (request, response) => {
		const { pathname, searchParams } = new URL(request.url, `https://${NAME}`);
		// The browser keeps single files of the real store for ten minutes, but none from a server with a certificate like this one's.
		if (isAway && !pathname.startsWith('/vscode/unpkg/')) return void request.socket.destroy();
		requests.push(pathname);
		const answer = (status, body, type = 'application/json') => response.writeHead(status, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': type, 'content-length': Buffer.byteLength(body ?? '') }).end(body);
		if (request.method === 'OPTIONS') return void answer(200);
		if (pathname === '/vscode/gallery/extensionquery') {
			let body = '';
			for await (const part of request) body += part;
			return void answer(200, JSON.stringify(find(extensions, JSON.parse(body))));
		}
		const files = listOf(extensions, pathname);
		if (files) return void answer(200, JSON.stringify(files));
		const signed = signedBy(extensions, pathname);
		if (signed) return void answer(200, sign(forged.includes(signed.name) ? Buffer.from('another file') : fs.readFileSync(signed.pack), privateKey), 'application/zip');
		const wanted = packFor(extensions, pathname, searchParams.get('targetPlatform')) ?? fileFor(extensions, pathname);
		if (!wanted) return void answer(404, '{}');
		if (wanted.endsWith('.vsix')) await held;
		answer(200, fs.readFileSync(wanted), TYPES[path.extname(wanted)] ?? 'application/octet-stream');
	});
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	return {
		requests,
		/** Whether it has gone, or this computer has no network. Files that the browser would still have come all the same. */
		setAway(value) {
			isAway = value;
			if (isAway) server.closeAllConnections();
		},
		/** The archives come when somebody calls what this returns, as with a slow network. */
		hold() {
			const { promise, resolve } = Promise.withResolvers();
			held = promise;
			return resolve;
		},
		/** The way VS Code's side of the page writes it: see signatures.ts. */
		key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
		args: [`--host-resolver-rules=MAP ${NAME} 127.0.0.1:${server.address().port}`, '--ignore-certificate-errors'],
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}

/** One build of an extension: the one for a platform, or the first. */
function buildOf(extensions, publisher, name, target) {
	const builds = extensions.get(`${publisher}.${name}`.toLowerCase()) ?? [];
	return builds.find(({ manifest }) => manifest.__target === target) ?? builds[0];
}

function signedBy(extensions, address) {
	const [, publisher, name, target] = /^\/api\/([^/]+)\/([^/]+)\/.*?(?:@([\w-]+))?\.sigzip$/.exec(address) ?? [];
	const pack = name && packFor(extensions, `/vscode/gallery/publishers/${publisher}/vsextensions/${name}/0/vspackage`, target);
	return pack && { name, pack };
}

/** The archive with all of an extension, if it is next to the folder: `NAME.vsix` for `NAME/extension`, and `NAME@alpine-arm64.vsix`. */
function packFor(extensions, address, target) {
	const [, publisher, name] = /^\/vscode\/gallery\/publishers\/([^/]+)\/vsextensions\/([^/]+)\/[^/]+\/vspackage$/.exec(address) ?? [];
	const found = buildOf(extensions, publisher, name, target);
	const pack = found && `${path.dirname(found.folder)}${target === 'alpine-arm64' ? `@${target}` : ''}.vsix`;
	return pack && fs.existsSync(pack) ? pack : undefined;
}

/** What is in the folder of an extension, as the store answers it. VS Code looks for the texts of a package.json there. */
function listOf(extensions, address) {
	const [, publisher, name, target] = /^\/vscode\/unpkg\/([^/]+)\/([^/]+)\/[^/+]+(?:\+([^/]+))?\/extension\/?$/.exec(address) ?? [];
	const found = buildOf(extensions, publisher, name, target);
	return found && fs.readdirSync(found.folder, { withFileTypes: true }).map(one => `https://${NAME}${address.replace(/\/$/, '')}/${one.name}${one.isDirectory() ? '/' : ''}`);
}

/** The file of an extension that an address of the store means. */
function fileFor(extensions, address) {
	const pathname = address.replace(/^\/vscode\/asset\/(.*)\/Microsoft\.VisualStudio\.Code\.Manifest$/, '/vscode/unpkg/$1/package.json');
	const { publisher, name, target, file } = (/^\/vscode\/unpkg\/(?<publisher>[^/]+)\/(?<name>[^/]+)\/[^/+]+(?:\+(?<target>[^/]+))?\/(?<file>.*)$/.exec(pathname)
		?? /^\/api\/(?<publisher>[^/]+)\/(?<name>[^/]+)\/(?:(?<target>[^/]+)\/)?[^/]+\/file\/(?<file>.*)$/.exec(pathname))?.groups ?? {};
	const found = buildOf(extensions, publisher, name, target);
	if (!found) return undefined;
	const wanted = path.join(found.folder, path.normalize(`/${decodeURIComponent(file).replace(/^extension\//, '')}`));
	return fs.existsSync(wanted) && fs.statSync(wanted).isFile() ? wanted : undefined;
}

/** The kinds of a filter in VS Code's requests: `FilterType`. */
const [ID, WORDS] = [7, 10];

function find(extensions, { filters: [{ criteria }] }) {
	const ids = criteria.filter(({ filterType }) => filterType === ID).map(({ value }) => value.toLowerCase());
	const words = criteria.find(({ filterType }) => filterType === WORDS)?.value.toLowerCase();
	const found = [...extensions].filter(([id]) => (ids.length ? ids.includes(id) : words !== undefined && id.includes(words)));
	return { results: [{ extensions: found.map(([id, builds]) => {
		const all = builds.map(({ manifest }) => describe(id, manifest));
		return { ...all[0], tags: all.flatMap(({ tags }) => tags), versions: all.flatMap(({ versions }) => versions) };
	}), resultMetadata: [{ metadataType: 'ResultCount', metadataItems: [{ name: 'TotalCount', count: found.length }] }] }] };
}

function describe(id, { publisher, name, version, displayName = name, description = '', engines, main, browser, extensionDependencies = [], extensionPack = [], __target: target = 'universal' }) {
	const property = (key, value) => ({ key: `Microsoft.VisualStudio.Code.${key}`, value: String(value) });
	// Without code, there is nothing that needs a PC.
	const isForWeb = !!browser || !main;
	const time = '2026-01-01T00:00:00Z';
	const asset = `https://${NAME}/vscode/asset/${publisher}/${name}/${version}${target === 'universal' ? '' : `+${target}`}`;
	const file = `https://${NAME}/api/${publisher}/${name}/${target === 'universal' ? '' : `${target}/`}${version}/file`;
	return {
		extensionId: id, extensionName: name, displayName, shortDescription: description,
		publisher: { displayName: publisher, publisherId: publisher, publisherName: publisher, domain: null, isDomainVerified: null },
		versions: [{
			version, lastUpdated: time, targetPlatform: target, assetUri: asset, fallbackAssetUri: asset,
			files: [
				{ assetType: 'Microsoft.VisualStudio.Code.Manifest', source: `${file}/package.json` },
				// VS Code offers no button for extensions without one. Nobody downloads it.
				{ assetType: 'Microsoft.VisualStudio.Services.VsixSignature', source: `${file}/${publisher}.${name}.sigzip` },
			],
			properties: [property('Engine', engines.vscode), property('ExtensionDependencies', extensionDependencies), property('ExtensionPack', extensionPack), ...(isForWeb ? [property('WebExtension', true)] : [])],
		}],
		statistics: [], tags: isForWeb ? ['__web_extension'] : [], releaseDate: time, publishedDate: time, lastUpdated: time, categories: ['Other'], flags: '',
	};
}

/** Installs an extension, and answers the question about its publisher as somebody who trusts it. Returns the question. */
export async function install(editor, id, until) {
	await editor.start('workbench.extensions.installExtension', id);
	const button = await until('the question about the publisher', async () => {
		for (const button of await editor.page.$$('.monaco-dialog-box .monaco-button')) {
			if ((await button.evaluate(b => b.textContent)).includes('Install')) return button;
		}
	}, 30000);
	const question = await editor.text('.monaco-dialog-box .dialog-message-container');
	await button.click();
	return question;
}
