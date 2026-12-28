// Report native `.node` load failures even when an extension catches the error and silently disables a feature.

import { URI } from '../../../base/common/uri.js';
import type { ExtensionPaths } from '../common/extHostExtensionService.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';

/** Whether this is such a file for the machine of the container. Many bring one for each system, and the others matter to nobody here. */
export function isProcessorCode(path: string, data: Uint8Array): boolean {
	const [ELF, ARM64] = [0x7f454c46, 183];
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	return path.endsWith('.node') && data.length > 20 && view.getUint32(0) === ELF && view.getUint16(18, true) === ARM64;
}

/** Undefined until the extensions can start. What comes before that waits here. */
let report: ((path: string, error: Error) => void) | undefined;
const early: [string, Error][] = [];
const tell = (path: string, error: Error) => report ? report(path, error) : early.push([path, error]);

/** Some of the files that came with the extension in this folder. */
export function tellOfProcessorCode(folder: string, paths: readonly string[]): void {
	const names = [...new Set(paths.map(path => path.split('/').pop()))];
	if (names.length) {
		tell(folder, new Error(`${names.join(', ')}: cannot load code for a processor`));
	}
}

/** Calls `onFound` for the extensions that bring such files, and for each such file that does not load. */
export function reportProcessorCode(paths: () => Promise<ExtensionPaths>, onFound: (extension: IExtensionDescription, error: Error) => void): void {
	report = (path, error) => void paths().then(all => all.findSubstr(URI.file(path))).then(extension => extension && onFound(extension, error));
	early.splice(0).forEach(([path, error]) => tell(path, error));
	const { dlopen } = process;
	process.dlopen = function (this: unknown, ...args) {
		try {
			return dlopen.apply(process, args);
		} catch (error) {
			tell(args[1], error);
			throw error;
		}
	};
}
