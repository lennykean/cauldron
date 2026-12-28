// Several processes that share one port.
const cluster = require('node:cluster');
const http = require('node:http');
const { once } = require('node:events');

if (cluster.isPrimary) {
  main();
} else {
  http.createServer((request, response) => {
    response.end(`worker ${cluster.worker.id}`);
    if (request.url === '/stop') process.exit(2);
  }).listen(8080, '127.0.0.1');
}

async function main() {
  const workers = [cluster.fork(), cluster.fork()];
  await Promise.all(workers.map((worker) => once(worker, 'listening')));
  const answers = new Set();
  while (answers.size < 2) {
    answers.add(await (await fetch('http://127.0.0.1:8080/', { headers: { connection: 'close' } })).text());
  }
  console.log([...answers].sort());
  for (const worker of workers) worker.disconnect();
  console.log((await Promise.all(workers.map((worker) => once(worker, 'exit')))).map(([code]) => code));
}
