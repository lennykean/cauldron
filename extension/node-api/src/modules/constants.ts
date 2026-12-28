// `constants`: an old name for the numbers of `fs` and `os` together. Many packages still have it.

import { constants as files } from './fs.ts';
import { constants as system } from './os.ts';

const all = { ...system.signals, ...system.errno, ...system.priority, ...files };

// Only `require` still reads it.
export { all as 'module.exports' };
export default all;
