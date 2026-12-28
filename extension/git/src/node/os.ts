// Node's `os`, for the open container.

import { environment } from '../environment.ts';

export const homedir = () => environment().home;
export const tmpdir = () => '/tmp';
export const type = () => 'Linux';
export const platform = () => 'linux';
export const arch = () => 'arm64';
export const release = () => '6.12';
/** Git sends this to servers, as a part of its name. */
export const version = () => 'Cauldron';
export const EOL = '\n';
