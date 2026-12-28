// Serves the demo page, with the headers that shared memory needs.
import { startServer } from './server.mjs';

const { url } = await startServer({ port: Number(process.env.PORT ?? 8123) });
console.log(`Open ${url}/web/index.html in Chrome. Press Ctrl-C here to stop.`);
