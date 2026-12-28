// The first script in every worker of the workbench. See `ExtensionPageWebWorkerService`.

export interface IWorkerStart {
	readonly script: string;
	readonly nlsMessages: string[] | undefined;
	readonly nlsLanguage: string | undefined;
	readonly fileRoot: string | undefined;
	readonly product: unknown;
}

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (e: MessageEvent<IWorkerStart>) => {
	scope.onmessage = null;
	const { script, nlsMessages, nlsLanguage, fileRoot, product } = e.data;
	Object.assign(globalThis, {
		_VSCODE_NLS_MESSAGES: nlsMessages,
		_VSCODE_NLS_LANGUAGE: nlsLanguage,
		_VSCODE_FILE_ROOT: fileRoot,
		_VSCODE_PRODUCT_JSON: product,
	});
	await import(script);
	scope.postMessage({ type: 'vscode-worker-ready' });
};
