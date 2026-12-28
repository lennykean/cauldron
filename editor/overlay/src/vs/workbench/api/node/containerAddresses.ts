// The desktop's extension host in a page of Cauldron. It expects that an extension, its storage and its logs are folders
// on its own computer, which is the container of the project here. VS Code's web version, which it talks to, has
// addresses of the store and of the browser's storage for the same things.

import { mkdirSync, realpathSync } from 'fs';
import { folderIsMissing } from '../common/extensionFolders.js';
import { fileAt } from '../../../code/browser/installedExtensions/fileAddress.js';
import { IURITransformer, URITransformer, UriParts } from '../../../base/common/uriIpc.js';
import { URI } from '../../../base/common/uri.js';
import { IExtensionHostInitData, UIKind } from '../../services/extensions/common/extensionHostProtocol.js';

let realHome: string | undefined;
/** Without links in it, because VS Code finds the extension of a file by the real path of the file. */
function home(): string {
	if (!realHome) {
		const wanted = process.env['HOME'] || '/root';
		mkdirSync(wanted, { recursive: true });
		realHome = realpathSync(wanted);
	}
	return `${realHome}/.cauldron`;
}

/** How the store names a file of an extension. The version can have a platform behind it. */
const STORE = /^\/vscode\/unpkg\/([^/]+)\/([^/]+)\/([^/+]+)[^/]*\/extension(\/.*)?$/;

/** Those that VS Code brings along have one archive, which is a folder as in VS Code for the desktop. */
const BUILT_IN = /^(.*\/vscode-extensions\/([0-9a-f]+))(\/extensions\/[^/]+)(\/.*)?$/;

/** The archive with an extension, and the folder that it becomes. */
export interface Origin { archive: URI; folder: string }
const origins = new Map<string, Origin>();
/** Where an extension comes from that the window has told about. Its address says more than the folder: the platform. */
export const originOf = (folder: string): Origin | undefined => origins.get(folder);
export const allOrigins = (): Origin[] => [...new Set(origins.values())];

let builtIns: Origin | undefined;
/** The archive with those that VS Code brings along, if some of them are in this host. */
export const originOfBuiltIns = (): Origin | undefined => builtIns;

/** An extension is a folder in the container. */
function extensionFolder(uri: UriParts): UriParts {
	const [, archive, archiveVersion, inArchive, path = ''] = BUILT_IN.exec(uri.path ?? '') || [];
	if (archive) {
		const folder = `${home()}/vscode-${archiveVersion}`;
		builtIns ??= { archive: URI.from({ ...uri, path: archive }), folder };
		origins.set(folder + inArchive, builtIns);
		return { scheme: 'file', path: folder + inArchive + path };
	}
	const own = fileAt(uri);
	if (own) {
		const folder = `${home()}/extensions/${own.name}`;
		if (own.file === '' || own.file === '/') {
			origins.set(folder, { archive: URI.from(uri), folder });
		}
		return { scheme: 'file', path: folder + own.file };
	}
	const [, publisher, name, version, file = ''] = uri.scheme === 'https' && STORE.exec(uri.path ?? '') || [];
	if (!publisher) {
		return uri;
	}
	const folder = `${home()}/extensions/${`${publisher}.${name}`.toLowerCase()}-${version}`;
	if (file === '' || file === '/') {
		origins.set(folder, { archive: URI.from(uri), folder });
	}
	return { scheme: 'file', path: folder + file };
}

/** Only one direction: what the host answers are files of the container, and the window can read those. */
export const containerAddresses: IURITransformer = new URITransformer({
	transformIncoming: extensionFolder,
	transformOutgoing: uri => uri,
	transformOutgoingScheme: scheme => scheme,
});

/** Changes what the window says at the start, so that it fits to a desktop whose computer is the container. */
export function moveIntoContainer(data: IExtensionHostInitData): void {
	// Extensions can create their own storage and log folders with one mkdir. VS Code adds the workspace ID itself.
	const folder = (name: string): URI => {
		const uri = URI.file(`${home()}/data/${name}`);
		try {
			mkdirSync(uri.fsPath, { recursive: true });
		} catch (error) {
			// Keep the real path. Extensions that do not need this folder can still run.
			folderIsMissing(uri.path, error as Error);
			console.error('Cannot create extension folder', uri.fsPath, error);
		}
		return uri;
	};
	// Some extensions look there for others, and for what these bring along.
	const builtIn = data.extensions.allExtensions.map(({ extensionLocation }) => BUILT_IN.exec(extensionLocation.path)).find(found => found);
	data.environment.appRoot = URI.file(builtIn ? `${home()}/vscode-${builtIn[2]}` : import.meta.dirname);
	data.environment.globalStorageHome = folder('globalStorage');
	data.environment.workspaceStorageHome = folder('workspaceStorage');
	data.logsLocation = folder(`logs/${data.logsLocation.path.split('/').filter(Boolean).slice(-2).join('/')}`);
	data.environment.appHost = 'desktop';
	data.uiKind = UIKind.Desktop;
}
