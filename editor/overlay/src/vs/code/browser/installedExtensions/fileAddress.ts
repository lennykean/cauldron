// The address of an extension that somebody has installed from a file: `cauldron-vsix:/HASH/ID-VERSION/extension`. It is
// none of this page's own, so such an extension is behind the wall like one from the store: see wall.ts. The hash is of the
// whole archive. So another file with the same name and version is another extension, and nobody can guess the address of
// a private one.
//
// This file imports nothing, because the page and the host for the desktop both need it.

export const FILE_SCHEME = 'cauldron-vsix';

interface Address { scheme: string; path?: string }

const LOCATION = /^\/([0-9a-f]{64})\/([a-z0-9][\w.-]*)\/extension(\/.*)?$/;

export const pathOf = (hash: string, id: string, version: string): string => `/${hash}/${id.toLowerCase()}-${version}/extension`;

/** `name` is what its folder in a container is called, and `file` begins with a slash if there is one. */
export function fileAt({ scheme, path = '' }: Address): { hash: string; name: string; file: string } | undefined {
	const [, hash, name, file = ''] = scheme === FILE_SCHEME && LOCATION.exec(path) || [];
	return hash ? { hash, name: `${name}-${hash.slice(0, 12)}`, file } : undefined;
}
