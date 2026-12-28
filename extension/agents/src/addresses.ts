/** The `file:` URL of a path in the container. */
export const fileUrl = (path: string): string => `file://${path.split('/').map(encodeURIComponent).join('/')}`;

/** The path of a `file:` URL. Some agents put another word in front of it for the version that they suggest. */
export const pathOf = (url: string): string => decodeURIComponent(url.replace(/^[\w-]+:(\/\/[^/]*)?/, ''));
