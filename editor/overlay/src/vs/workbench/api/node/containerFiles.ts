// The files of installed extensions, in the container of the project. The first time that an extension comes to a
// container, all of them are written there: it can bring programs, and these need the files too.

import * as fs from 'fs';
import { inflateRawSync } from 'zlib';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { allOrigins, originOf, originOfBuiltIns, type Origin } from './containerAddresses.js';
import { isProcessorCode, tellOfProcessorCode } from './processorCode.js';

type Location = Pick<URI, 'scheme' | 'authority' | 'path'>;
/** The script around this program has them: see node/host/packs.ts. */
declare const cauldronPacks: { unpack(location: Location & { isMusl: boolean }, folder: string, tools: { fs: typeof fs; inflate(data: Uint8Array): Uint8Array; unique: string; see(path: string, data: Uint8Array): void }): Promise<boolean> };

const started = new Map<string, Promise<boolean>>();

/** Alpine and others have musl as their library for C, and most programs of extensions have a build of their own for that. */
let isMusl: boolean | undefined;
const hasMusl = () => fs.existsSync('/lib/ld-musl-aarch64.so.1') && !fs.existsSync('/lib/ld-linux-aarch64.so.1');

/**
 * VS Code asks for the real path of each extension at the start, and when somebody installs one. For those from the store,
 * that is where their files will be, so this begins to write them. Nobody waits here, so a large one delays no other.
 */
export function folderOf(folder: string): Promise<string> | undefined {
	if (!originOf(folder)) {
		return undefined;
	}
	// Whoever needs the files hears of the problem.
	filesOf(folder).catch(() => { });
	return Promise.resolve(folder);
}

/** Waits until an extension has all that it finds on a computer when it starts. Does nothing for folders that are not from the store. */
export async function filesOf(extension: string): Promise<void> {
	const [own, builtIns] = [originOf(extension), originOfBuiltIns()];
	if (!own) {
		return;
	}
	// On a computer all files are there before anything starts, and some extensions read or change VS Code's own ones
	// while they load. So these are there first, and none of them starts while an installed one still waits: it would be
	// too late for the change. If some files do not come, only whoever needs them fails.
	const others = own === builtIns ? allOrigins() : builtIns ? [builtIns] : [];
	await Promise.all(others.map(origin => write(origin).catch(() => { })));
	await write(own);
	if (own === builtIns) {
		// Those that have waited for the same files load now.
		await new Promise<void>(done => setImmediate(done));
	}
}

async function write({ archive, folder }: Origin): Promise<void> {
	let files = started.get(folder);
	if (!files) {
		isMusl ??= hasMusl();
		const forProcessor: string[] = [];
		const see = (path: string, data: Uint8Array) => void (isProcessorCode(path, data) && forProcessor.push(path));
		files = cauldronPacks.unpack({ scheme: archive.scheme, authority: archive.authority, path: archive.path, isMusl }, folder, { fs, inflate: (data, size) => inflateRawSync(data, { maxOutputLength: size + 1 }), unique: generateUuid(), see });
		started.set(folder, files);
		// Somebody can try again, for example after the network was gone.
		files.then(() => tellOfProcessorCode(folder, forProcessor), () => started.delete(folder));
	}
	await files;
}
