// How fast a web server and its client are together, in one process.
const http = require('node:http');

const server = http.createServer((_, response) => response.end('hello')).listen(0, '127.0.0.1', async () => {
  const agent = new http.Agent({ keepAlive: true });
  const get = () =>
    new Promise((resolve, reject) => {
      http.get({ port: server.address().port, host: '127.0.0.1', agent }, (response) => response.resume().on('end', resolve)).on('error', reject);
    });
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let i = 0; i < 300; i++) await get();
  }));
  console.log('3000 requests');
  agent.destroy();
  server.close();
});
