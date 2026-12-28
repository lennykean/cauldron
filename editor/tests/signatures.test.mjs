// The signature of an extension: see overlay/src/vs/code/browser/installedExtensions/signatures.ts.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { isSigned } from '../overlay/src/vs/code/browser/installedExtensions/signatures.ts';
import { sign } from './store.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const pack = crypto.randomBytes(100_000);
const signature = new Blob([sign(pack, privateKey)]);

test('an archive has to be the one that was signed, bit by bit', async () => {
	assert.equal(await isSigned(new Blob([pack]), signature, key), true);
	const changed = Buffer.from(pack);
	changed[50_000] ^= 1;
	assert.equal(await isSigned(new Blob([changed]), signature, key), false);
	assert.equal(await isSigned(new Blob([pack, 'more']), signature, key), false);
});

test('nobody else can sign', async () => {
	assert.equal(await isSigned(new Blob([pack]), signature), false);
	const other = crypto.generateKeyPairSync('ed25519');
	assert.equal(await isSigned(new Blob([pack]), new Blob([sign(pack, other.privateKey)]), key), false);
});

test('without a signature in it, a file proves nothing', async () => {
	for (const text of ['', 'not a ZIP file', 'x'.repeat(5000)]) assert.equal(await isSigned(new Blob([pack]), new Blob([text]), key), false);
});

test('Open VSX still signs in this way', { skip: !process.env.NETWORK && 'NETWORK=1 asks the store' }, async () => {
	const { files, publicKey: address } = await fetch('https://open-vsx.org/api/EditorConfig/EditorConfig').then(response => response.json()).then(({ files }) => ({ files, publicKey: files.publicKey }));
	const [archive, signed] = await Promise.all([files.download, files.signature].map(async url => (await fetch(url)).blob()));
	assert.equal(await isSigned(archive, signed), true, `Has the key changed? ${address}`);
});
