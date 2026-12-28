// Serves the demo page. usage: node serve.mjs [PORT]
import { serve } from './server.mjs';

const port = +(process.argv[2] ?? 8123);
await serve({ port });
console.log(`Open http://127.0.0.1:${port}/ in Chrome. Ctrl-C stops the server.`);
