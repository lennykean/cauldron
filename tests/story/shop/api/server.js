import { createServer } from 'node:http';
import pg from 'pg';

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
await db.query('CREATE TABLE IF NOT EXISTS visits (at timestamptz NOT NULL DEFAULT now())');

createServer(async ({ url }, response) => {
  if (url === '/api/health') return response.end('ok');
  if (url !== '/api/visits') return response.writeHead(404).end();
  try {
    await db.query('INSERT INTO visits DEFAULT VALUES');
    const { rows: [{ count }] } = await db.query('SELECT count(*)::int FROM visits');
    response.setHeader('content-type', 'application/json').end(JSON.stringify({ visits: count }));
  } catch (error) {
    console.error(error);
    response.writeHead(500).end();
  }
}).listen(3000, () => console.log('listens on 3000'));
