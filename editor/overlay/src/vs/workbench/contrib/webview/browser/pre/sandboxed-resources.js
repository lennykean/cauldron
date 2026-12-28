// Loads files for webviews without a service worker, such as those in a sandboxed page of a Chrome extension.
//
// VS Code gives webviews made-up addresses such as https://memfs+.vscode-resource.vscode-cdn.net/project/logo.png,
// and a service worker answers them. A sandboxed page cannot have a service worker. Here the page asks the
// workbench for the file itself, and puts a blob: address in its place.

/** When something outside of this page takes the keyboard, the browser forgets which field had it. Whoever comes back types on there. */
function rememberField() {
	/** @type {HTMLElement | undefined} */
	let last;
	addEventListener('focusin', ({ target }) => { last = /** @type {HTMLElement} */ (target); }, true);
	// A page that has a place of its own for the keyboard goes first.
	addEventListener('focus', () => {
		if (document.activeElement === document.body && last?.isConnected) {
			last.focus({ preventScroll: true });
		}
	});
}

/**
 * The pages of Cauldron are cross-origin isolated. Chrome only shows other sites in them without their cookies. Previews
 * of apps agree to be there, and need their service worker, which such a frame does not have: it would wait for Cauldron
 * for ever. They are neighbours of this page: 8080.cauldron.localhost next to webview-1ab2.cauldron.localhost.
 *
 * @param {HTMLIFrameElement} frame
 * @param {string | null} address where it goes next
 */
function keepApart(frame, address) {
	const neighbours = /^[^.]+(\..+)$/.exec(location.host)?.[1];
	const isNeighbour = !!neighbours && !!address && !!URL.parse(address, document.baseURI)?.host.endsWith(neighbours);
	frame.toggleAttribute('credentialless', !isNeighbour);
}

/** Many views add their frame first, and say where it goes later. Chrome looks at the attribute whenever a frame goes somewhere. */
function watchFrames() {
	const { prototype } = HTMLIFrameElement;
	const src = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(prototype, 'src'));
	Object.defineProperty(prototype, 'src', {
		...src,
		set(address) {
			keepApart(this, String(address));
			src.set?.call(this, address);
		},
	});
	const setAttribute = prototype.setAttribute;
	prototype.setAttribute = function (name, value) {
		if (String(name).toLowerCase() === 'src') {
			keepApart(this, String(value));
		}
		setAttribute.call(this, name, value);
	};
}

/**
 * @param {string} baseAuthority vscode-resource.vscode-cdn.net
 * @param {{ postMessage(channel: string, data: any): void, onMessage(channel: string, handler: (e: any, data: any) => void): void }} host
 * @param {() => boolean} hasServiceWorker Then the addresses stay as they are.
 */
export function createResourceLoader(baseAuthority, host, hasServiceWorker) {
	const suffix = '.' + baseAuthority;
	let lastId = 0;
	/** @type {Map<number, (response: Response) => void>} */
	const waiting = new Map();
	/** @type {Map<string, Promise<string>>} */
	const blobUrls = new Map();

	host.onMessage('did-load-resource', (_e, data) => {
		const answer = waiting.get(data.id);
		waiting.delete(data.id);
		answer?.(data.status === 200 || data.status === 206
			? new Response(data.stream, { status: data.status, headers: { 'Content-Type': data.mime, 'Access-Control-Allow-Origin': '*', ...(data.range ? { 'Content-Range': data.range } : {}) } })
			: new Response(null, { status: data.status === 304 ? 404 : data.status }));
	});

	/** @param {string | null | undefined} url @param {string} [base] */
	function asResourceUrl(url, base = document.baseURI) {
		if (!url || /^(data|blob):/i.test(url)) {
			return undefined;
		}
		try {
			const parsed = new URL(url, base);
			return parsed.hostname.endsWith(suffix) ? parsed : undefined;
		} catch {
			return undefined;
		}
	}

	/** @param {URL} url @returns {Promise<Response>} */
	function load(url) {
		const [scheme, ...authority] = url.hostname.slice(0, -suffix.length).split('+');
		const id = ++lastId;
		return new Promise(resolve => {
			waiting.set(id, resolve);
			host.postMessage('load-resource', { id, scheme, authority: authority.join('+'), path: url.pathname, query: url.search.slice(1) });
		});
	}

	/** @param {URL} url @returns {Promise<string>} */
	function asBlobUrl(url) {
		const key = url.href.replace(/#.*$/, '');
		let result = blobUrls.get(key);
		if (!result) {
			result = (async () => {
				const response = await load(url);
				if (!response.ok) {
					blobUrls.delete(key);
					throw new Error(`${response.status} ${key}`);
				}
				const type = response.headers.get('Content-Type') ?? '';
				if (/^text\/css/i.test(type) || /\.css$/i.test(url.pathname)) {
					return URL.createObjectURL(new Blob([await rewriteCss(await response.text(), url.href)], { type: 'text/css' }));
				}
				return URL.createObjectURL(await response.blob());
			})();
			blobUrls.set(key, result);
		}
		return result.then(blob => blob + url.hash);
	}

	/** @param {string} css @param {string} base */
	async function rewriteCss(css, base) {
		const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"']*))\s*\)|@import\s+(?:"([^"]*)"|'([^']*)')/g;
		const parts = [];
		let last = 0;
		for (const match of css.matchAll(pattern)) {
			const target = match.slice(1).find(x => x !== undefined)?.trim();
			const url = asResourceUrl(target, base);
			if (url) {
				const blob = await asBlobUrl(url).catch(() => undefined);
				if (blob) {
					parts.push(css.slice(last, match.index), match[0].startsWith('@import') ? `@import "${blob}"` : `url("${blob}")`);
					last = match.index + match[0].length;
				}
			}
		}
		return parts.join('') + css.slice(last);
	}

	const attributes = ['src', 'href', 'poster', 'data', 'srcset'];
	const selector = 'img, script[src], link[href], source, video, audio, track, image, use, object, embed, [style*="url("], style';

	/** @param {Element} element @param {string} [base] */
	async function rewriteElement(element, base) {
		if (element.localName === 'style') {
			if (element.textContent?.includes('url(') || element.textContent?.includes('@import')) {
				const css = await rewriteCss(element.textContent, base ?? document.baseURI);
				if (css !== element.textContent) {
					element.textContent = css;
				}
			}
			return;
		}
		const style = element.getAttribute('style');
		if (style?.includes('url(')) {
			const css = await rewriteCss(style, base ?? document.baseURI);
			if (css !== style) {
				element.setAttribute('style', css);
			}
		}
		for (const name of attributes) {
			const value = element.getAttribute(name);
			if (!value) {
				continue;
			}
			if (name === 'srcset') {
				const candidates = await Promise.all(value.split(/,\s+/).map(async candidate => {
					const [address, ...size] = candidate.trim().split(/\s+/);
					const url = asResourceUrl(address, base);
					const blob = url && await asBlobUrl(url).catch(() => undefined);
					return [blob ?? address, ...size].join(' ');
				}));
				if (candidates.join(', ') !== value) {
					element.setAttribute(name, candidates.join(', '));
				}
				continue;
			}
			const url = asResourceUrl(value, base);
			if (url) {
				const blob = await asBlobUrl(url).catch(e => { console.warn(`Webview could not load ${e.message}`); return undefined; });
				// The page may have changed the attribute again in the meantime.
				if (blob && element.getAttribute(name) === value) {
					element.setAttribute(name, blob);
				}
			}
		}
	}

	return {
		/**
		 * Before the content is shown: replace every address in it.
		 * @param {Document} newDocument
		 */
		async rewriteDocument(newDocument) {
			for (const frame of newDocument.querySelectorAll('iframe')) {
				keepApart(frame, frame.getAttribute('src'));
			}
			if (hasServiceWorker()) {
				return;
			}
			const base = newDocument.querySelector('base')?.getAttribute('href') ?? undefined;
			await Promise.all(Array.from(newDocument.querySelectorAll(selector), element => rewriteElement(element, base)));

			// Files now come from blob: addresses, and so do module workers (see `watch`).
			const csp = newDocument.querySelector('meta[http-equiv="Content-Security-Policy" i]');
			const policy = csp?.getAttribute('content');
			if (csp && policy) {
				csp.setAttribute('content', policy
					.replaceAll(`https://*.${baseAuthority.split('.').slice(1).join('.')}`, match => `${match} blob:`)
					.replace(/script-src\s(?!\s*'none')/, match => `${match}blob: `));
			}
		},

		/** After the content is shown: do the same for what its scripts add or fetch. */
		watch() {
			watchFrames();
			rememberField();
			if (hasServiceWorker()) {
				return;
			}
			new MutationObserver(records => {
				for (const { type, target, addedNodes } of records) {
					if (type === 'attributes' && /** @type {Element} */(target).matches(selector)) {
						void rewriteElement(/** @type {Element} */(target));
					}
					for (const node of addedNodes) {
						if (node instanceof Element) {
							for (const element of [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]) {
								void rewriteElement(element);
							}
						}
					}
				}
			}).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: [...attributes, 'style'] });

			// Chrome does not start a module worker from a blob in a sandboxed page, but a classic worker can import the blob.
			window.Worker = class extends Worker {
				/** @param {string | URL} url @param {WorkerOptions} [options] */
				constructor(url, options) {
					if (options?.type === 'module' && String(url).startsWith('blob:')) {
						const start = (/** @type {string} */ module) => {
							/** @type {MessageEvent[]} */
							const early = [];
							const keep = (/** @type {MessageEvent} */ e) => { e.stopImmediatePropagation(); early.push(e); };
							addEventListener('message', keep);
							import(module).then(() => {
								removeEventListener('message', keep);
								early.forEach(({ data, ports }) => dispatchEvent(new MessageEvent('message', { data, ports: [...ports] })));
							});
						};
						url = URL.createObjectURL(new Blob([`(${start})(${JSON.stringify(String(url))})`], { type: 'text/javascript' }));
						options = { ...options, type: 'classic' };
					}
					super(url, options);
				}
			};

			const nativeFetch = window.fetch;
			window.fetch = (input, init) => {
				const url = asResourceUrl(input instanceof Request ? input.url : String(input));
				return url ? load(url) : nativeFetch(input, init);
			};
		},
	};
}
