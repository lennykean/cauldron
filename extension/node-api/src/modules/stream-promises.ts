// `stream/promises`

import stream from 'stream';

export const { finished, pipeline } = (stream as unknown as { promises: typeof import('node:stream/promises') }).promises;
export default { finished, pipeline };
