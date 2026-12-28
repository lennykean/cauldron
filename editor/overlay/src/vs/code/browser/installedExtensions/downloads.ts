// How far the archive of an extension is. Some have more than 100 MB, and "Installing" alone looks like a page that
// hangs.

import { Emitter } from '../../../base/common/event.js';
import { localize } from '../../../nls.js';

/** A smaller one is here before anybody has read a number. */
const LARGE = 5e6;
/** In milliseconds. Nobody reads faster. */
const PAUSE = 250;

const words = new Map<string, string>();
const changed = new Emitter<string>();
/** The ID of the extension, in small letters. */
export const onDidDownload = changed.event;

/** `Installing 12 of 43 MB`, while its archive is on the way. */
export const wordsForDownload = (id: string): string | undefined => words.get(id.toLowerCase());

function say(id: string, text: string | undefined): void {
	if (text === undefined) {
		words.delete(id);
	} else {
		words.set(id, text);
	}
	changed.fire(id);
}

/** Reads the answer of the store to the end. */
export async function readAll(response: Response, extension: string): Promise<Blob> {
	const id = extension.toLowerCase();
	const total = Number(response.headers.get('content-length'));
	if (!response.body || !(total >= LARGE)) {
		return response.blob();
	}
	const inMB = (bytes: number) => Math.round(bytes / 1e6);
	let [loaded, last] = [0, 0];
	const count = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
		transform(chunk, controller) {
			loaded += chunk.length;
			controller.enqueue(chunk);
			if (performance.now() - last < PAUSE) {
				return;
			}
			last = performance.now();
			// The length can be that of a compressed answer.
			say(id, loaded > total ? localize('installing, so much', "Installing, {0} MB", inMB(loaded)) : localize('installing, so much of', "Installing {0} of {1} MB", inMB(loaded), inMB(total)));
		},
	});
	try {
		return await new Response(response.body.pipeThrough(count)).blob();
	} finally {
		say(id, undefined);
	}
}
