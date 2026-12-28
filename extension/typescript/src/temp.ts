// In the place of VS Code's temp.electron.ts. The extension writes empty files, to tell its server that nobody needs
// an answer any more. The server looks for them while it is busy. So these names are in memory that both share.

import { SHARED } from '@cauldron/node-api';

export const instanceTempDir = { value: `${SHARED}/typescript` };

let files = 0;
export const getTempFile = (prefix: string): string => `${instanceTempDir.value}/${prefix}-${++files}.tmp`;
