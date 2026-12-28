// The store signs each archive. VS Code on a desktop checks that, with a program of Microsoft for Microsoft's store. This
// is the same for Open VSX: whoever can change files at the store, but does not have its key, cannot change an extension.

/**
 * Open VSX's key, https://open-vsx.org/api/-/public-key/14ccb407-4e79-41ed-be5a-6d608325c45a. It is written here because a
 * key that comes from the same place as the archive proves nothing. If the store takes another one, this has to change.
 */
const KEY = 'MCowBQYDK2VwAyEAje+vAaSS1zHV5WHCJSa5UXvxRo6+yerEU3IEmtuEuF4=';
const FILE = '.signature.sig';

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), letter => letter.charCodeAt(0));

/** `signature` is a small ZIP file, as the store sends it. */
export async function isSigned(pack: Blob, signature: Blob, key: string = KEY): Promise<boolean> {
	const signed = await fileIn(new Uint8Array(await signature.arrayBuffer()), FILE);
	if (!signed) {
		return false;
	}
	const imported = await crypto.subtle.importKey('spki', bytesOf(key), 'Ed25519', false, ['verify']);
	return crypto.subtle.verify('Ed25519', imported, signed, await pack.arrayBuffer());
}

/** One file of a ZIP file. The list of all files is at its end. */
async function fileIn(zip: Uint8Array<ArrayBuffer>, wanted: string): Promise<ArrayBuffer | undefined> {
	const view = new DataView(zip.buffer);
	let end = zip.length - 22;
	while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) {
		end--;
	}
	if (end < 0) {
		return undefined;
	}
	let at = view.getUint32(end + 16, true);
	for (let left = view.getUint16(end + 10, true); left > 0; left--) {
		const [method, size, nameLength, extra, comment, start] = [view.getUint16(at + 10, true), view.getUint32(at + 20, true), view.getUint16(at + 28, true), view.getUint16(at + 30, true), view.getUint16(at + 32, true), view.getUint32(at + 42, true)];
		if (new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength)) === wanted) {
			const from = start + 30 + view.getUint16(start + 26, true) + view.getUint16(start + 28, true);
			const content = new Blob([zip.subarray(from, from + size)]);
			return method === 0 ? content.arrayBuffer() : new Response(content.stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
		}
		at += 46 + nameLength + extra + comment;
	}
	return undefined;
}
