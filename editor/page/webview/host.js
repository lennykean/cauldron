// The outer page of a webview. VS Code opens it because of the `webviewEndpoint` option in open-editor.ts.
//
// The content of a webview comes from VS Code extensions, so it must not have the origin of the workbench: it
// would have access to everything that is stored there. If this page is at another address than the workbench,
// both can have its origin. Otherwise the content runs in a sandboxed page with the origin 'null'. In a Chrome
// extension, such a page is also the only one that can use inline scripts and eval.
//
// This page stays for as long as the webview does. It passes messages between the workbench and the sandboxed
// page, and makes a new sandboxed page each time the content is replaced, because a page can only be written once.

const params = new URLSearchParams(location.search);
const hasOwnOrigin = location.origin !== params.get('parentOrigin');
const id = params.get('id');
const contentPage = new URL('../vscode/out/vs/workbench/contrib/webview/browser/pre/sandboxed.html', location.href);
contentPage.search = location.search;

const keyEventToken = crypto.randomUUID();
const channel = new MessageChannel();
const workbench = channel.port1;

/** @typedef {{ element: HTMLIFrameElement, port?: MessagePort, token?: string, queue: any[], scroll?: number, contentId?: number }} Frame */
/** @type {Frame | undefined} */ let active;  // on screen
/** @type {Frame | undefined} */ let pending; // loading, replaces `active` when it is ready
let beforeFirstContent = [];
const latest = new Map(); // messages that every new frame needs: styles and settings
const requests = new Map(); // files that the workbench is loading, and which frame asked for them
let lastRequest = 0;

function send(frame, message) {
	if (!frame.port) {
		frame.queue.push(message);
		return;
	}
	const stream = message.args?.stream;
	frame.port.postMessage(message, stream ? [stream] : []);
}

function createFrame(content) {
	pending?.element.remove();
	const element = document.createElement('iframe');
	element.className = 'loading';
	element.title = content.args.title ?? '';
	element.allowFullscreen = !!content.args.options.allowFullscreen;
	// Content that is still loading would take the keyboard away from what somebody uses in the meantime.
	const denied = "focus-without-user-activation 'none'";
	element.allow = [...['cross-origin-isolated', 'autoplay', 'clipboard-read', 'clipboard-write', 'fullscreen'].map(x => `${x} *`), denied].join('; ');
	// The manifest of a Chrome extension says the same. Without `allow-same-origin`, the origin is 'null'.
	element.sandbox.add('allow-scripts', 'allow-forms', 'allow-modals', 'allow-popups', 'allow-downloads', 'allow-pointer-lock');
	if (hasOwnOrigin) element.sandbox.add('allow-same-origin');
	element.src = contentPage.href;
	// New content starts at the scroll position of the old content.
	const scroll = active?.scroll === undefined ? [] : [{ channel: 'initial-scroll-position', args: active.scroll }];
	pending = { element, queue: [...latest.values(), ...scroll, content], scroll: active?.scroll, contentId: content.args.contentId };
	document.body.append(element);
}

workbench.onmessage = ({ data: message }) => {
	switch (message.channel) {
		case 'content':
			createFrame(message);
			beforeFirstContent.forEach(m => send(pending, m));
			beforeFirstContent = [];
			return;
		case 'message':
			// While new content loads, messages are meant for the new content.
			if (pending ?? active) {
				send(pending ?? active, message);
			} else {
				beforeFirstContent.push(message);
			}
			return;
		case 'did-load-resource': {
			// Only for the frame that asked. The file is a stream, and that can be handed over once.
			const request = requests.get(message.args.id);
			requests.delete(message.args.id);
			if (request && (request.frame === active || request.frame === pending)) {
				send(request.frame, { ...message, args: { ...message.args, id: request.id } });
			}
			return;
		}
		case 'styles':
		case 'set-confirm-before-close':
			latest.set(message.channel, message);
			break;
		case 'initial-scroll-position':
			if (!active && !pending) {
				beforeFirstContent.push(message);
			}
			break;
		case 'focus':
			// `focus` of the element does nothing if it had the focus before something outside of this page took it.
			(active ?? pending)?.element.contentWindow.focus();
			break;
	}
	for (const frame of [active, pending]) {
		if (frame) {
			send(frame, message);
		}
	}
};

function onContentMessage(frame, { channel, data }) {
	switch (channel) {
		case 'sandboxed-content-loaded': {
			if (frame !== pending) {
				return;
			}
			const hadFocus = document.hasFocus();
			active?.element.remove();
			active = frame;
			pending = undefined;
			frame.element.className = '';
			if (hadFocus) {
				frame.element.contentWindow.focus();
			}
			workbench.postMessage({ channel: 'did-load-content', data: { contentId: frame.contentId } });
			return;
		}
		case 'did-scroll':
			frame.scroll = data.scrollYPercentage;
			break;
		case 'load-resource':
			requests.set(++lastRequest, { frame, id: data.id });
			data = { ...data, id: lastRequest };
			break;
		case 'did-keydown':
		case 'did-keyup':
			// The token proves to the workbench that the key press comes from here and not from the content.
			data = { ...data, keyEventToken: data.keyEventToken === frame.token ? keyEventToken : '' };
			break;
	}
	workbench.postMessage({ channel, data });
}

// Somebody comes back to this view. The browser gives the keyboard to this page, which has nothing to type into. While it
// is still busy with that, it does not pass it on. Only pass it on if this page still has the keyboard when the turn ends.
addEventListener('focus', () => setTimeout(() => {
	if (document.hasFocus()) {
		active?.element.contentWindow.focus();
	}
}));

addEventListener('message', e => {
	const frame = [pending, active].find(f => f && f.element.contentWindow === e.source);
	if (!frame || frame.port || e.data?.target !== id || e.data.channel !== 'webview-ready') {
		return;
	}
	frame.port = e.ports[0];
	frame.token = e.data.data.keyEventToken;
	frame.port.onmessage = ({ data }) => onContentMessage(frame, data);
	const queue = frame.queue;
	frame.queue = [];
	queue.forEach(m => send(frame, m));
});

// Until there is content, this page has the keyboard.
for (const type of ['keydown', 'keyup']) {
	addEventListener(type, ({ key, keyCode, code, shiftKey, altKey, ctrlKey, metaKey, repeat, isTrusted }) => {
		workbench.postMessage({ channel: `did-${type}`, data: { key, keyCode, code, shiftKey, altKey, ctrlKey, metaKey, repeat, isTrusted, keyEventToken } });
	});
}

parent.postMessage({ target: id, channel: 'webview-ready', data: { keyEventToken, mountId: params.get('mountId') } }, params.get('parentOrigin'), [channel.port2]);
