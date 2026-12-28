// The page of the extension that has nothing but Scry, for the tests.

import { forwardToServiceWorker } from './forward.ts';

forwardToServiceWorker();
new Worker('worker.js', { type: 'module' });
