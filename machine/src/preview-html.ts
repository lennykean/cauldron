// Puts a script into an HTML page while the page streams through, so that it runs before all others.

/** Look no further than this. Real pages have their <head> in the first few hundred bytes. */
const MAX_START = 64 * 1024;

const SPACE = /^[\t\n\f\r ]+/;
/** What can come before the first content of a page. The last one is what ends the search. */
const COMMENT = /^<!--[^]*?-->/;
const DOCTYPE = /^<[!?][^>]*>/;
const HTML = /^<html(?=[\s>/])(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const HEAD = /^<head(?=[\s>/])(?:[^>"']|"[^"]*"|'[^']*')*>/i;
/** Something of the above that has not ended yet. */
const BEGUN = /^(?:<|<!|<\?[^>]*|<!-[^>]*|<!--[^]*|<!d[^>]*|<h|<ht|<htm|<he|<hea|<(?:html|head)(?:[\s/][^]*)?)$/i;

/**
 * Where a script in this page has to be: after the doctype, or the browser would treat the page as
 * one from the nineties, and at the start of <head>, if there is one. Returns null if more of the
 * page is needed to know. Each character of `text` is one byte.
 */
export function findStart(text: string, isAll = false): number | null {
  // The first three bytes can say how the page is encoded.
  if (text.length < 3 && !isAll) return null;
  let place = text.startsWith('\xef\xbb\xbf') ? 3 : 0;
  let at = place;
  for (;;) {
    at += SPACE.exec(text.slice(at))?.[0].length ?? 0;
    const rest = text.slice(at);
    const head = HEAD.exec(rest);
    if (head) return at + head[0].length;
    const other = COMMENT.exec(rest) ?? (rest.startsWith('<!--') ? null : DOCTYPE.exec(rest)) ?? HTML.exec(rest);
    if (!other) return !isAll && (rest === '' || BEGUN.test(rest)) ? null : place;
    at += other[0].length;
    place = at;
  }
}

/** Adds `script`, which is a tag, to the page. */
export function insertScript(page: ReadableStream<Uint8Array>, script: string): ReadableStream<Uint8Array> {
  let start: Uint8Array | null = new Uint8Array(0);
  const add = (controller: TransformStreamDefaultController<Uint8Array>, isAll: boolean) => {
    const bytes = start!;
    const isUtf16 = (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe);
    const place = isUtf16 ? null : findStart(new TextDecoder('latin1').decode(bytes.subarray(0, MAX_START)), isAll || bytes.length >= MAX_START);
    if (place === null && !isUtf16) return;
    start = null;
    // Nobody writes pages in UTF-16. If somebody does, they work without the script.
    if (place === null) return controller.enqueue(bytes);
    if (place) controller.enqueue(bytes.slice(0, place));
    controller.enqueue(new TextEncoder().encode(script));
    if (place < bytes.length) controller.enqueue(bytes.slice(place));
  };
  return page.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(piece, controller) {
      if (!start) return controller.enqueue(piece);
      const joined = new Uint8Array(start.length + piece.length);
      joined.set(start);
      joined.set(piece, start.length);
      start = joined;
      add(controller, false);
    },
    flush: (controller) => void (start?.length && add(controller, true)),
  }));
}
