/**
 * For work that takes `element` out of the page. If a frame in it has the focus, the browser gives it to nobody then, and
 * sends no event. Here, the window keeps it.
 */
export function keepFocus(element: HTMLElement | undefined, work: () => void): void {
	const document = element?.ownerDocument;
	const isInside = document?.hasFocus() && element?.contains(document.activeElement);
	work();
	if (isInside) {
		document?.defaultView?.focus();
	}
}

/**
 * Whether a question or another project lies over `element`. The browser then keeps the keyboard from it, but not when a
 * script gives it to the window of a frame.
 */
export function isBehind(element: HTMLElement | undefined): boolean {
	const question = [...element?.ownerDocument.querySelectorAll('dialog:modal') ?? []].at(-1);
	return !!element?.closest('[inert]') || !!question && !question.contains(element!);
}
