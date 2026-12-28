// A web server and its clients, all in this process.
const http = require('node:http');
const { once } = require('node:events');

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  if (url.pathname === '/echo') {
    const body = Buffer.concat(await request.toArray());
    response.writeHead(201, { 'Content-Type': request.headers['content-type'], 'X-Method': request.method });
    response.end(body.toString().toUpperCase());
  } else if (url.pathname === '/chunks') {
    for (let i = 0; i < 5; i++) {
      response.write(`chunk ${i};`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    response.end();
  } else if (url.pathname === '/large') {
    response.end(Buffer.alloc(5_000_000, 'x'));
  } else {
    response.statusCode = 404;
    response.end(`no ${url.pathname}`);
  }
});

async function main() {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const answer = await fetch(`${base}/echo`, { method: 'POST', body: JSON.stringify({ a: 1 }), headers: { 'Content-Type': 'application/json' } });
  console.log(answer.status, answer.headers.get('x-method'), await answer.json());
  console.log(await (await fetch(`${base}/chunks`)).text());
  console.log((await (await fetch(`${base}/large`)).arrayBuffer()).byteLength);
  const missing = await fetch(`${base}/missing`);
  console.log(missing.ok, missing.status, await missing.text());

  // One connection for many requests.
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ports = new Set();
  for (let i = 0; i < 20; i++) {
    const request = http.get(`${base}/${i}`, { agent });
    const [response] = await once(request, 'response');
    ports.add(response.socket.localPort);
    await response.toArray();
  }
  console.log(ports.size);
  agent.destroy();

  const all = await Promise.all(Array.from({ length: 50 }, (_, i) => fetch(`${base}/${i}`).then((response) => response.text())));
  console.log(all.join() === Array.from({ length: 50 }, (_, i) => `no /${i}`).join());
  await fetch(`${base}/chunks`, { signal: AbortSignal.timeout(1) }).then((response) => response.text()).catch((error) => console.log(error.name));

  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  await fetch(base).catch((error) => console.log(error.message, error.cause.code));
}

main();
