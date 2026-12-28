// The workbench adds an extension to its registry before its host knows about it.
// Keep those starts apart, including two installations with the same name.
import { Emitter } from '../../../base/common/event.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';

const starting = new WeakMap<IExtensionDescription, Emitter<boolean>>();

export function adding(extension: IExtensionDescription): void {
	starting.set(extension, new Emitter<boolean>());
}

export function whenStarted(extension: IExtensionDescription) {
	return starting.get(extension)?.event;
}

export function started(extension: IExtensionDescription | undefined, success: boolean): void {
	if (!extension) {
		return;
	}
	const end = starting.get(extension);
	if (end) {
		starting.delete(extension);
		end.fire(success);
		end.dispose();
	}
}
