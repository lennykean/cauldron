// TCP, UDP and Unix sockets.
const net = require('node:net');
const dgram = require('node:dgram');
const dns = require('node:dns');
const fs = require('node:fs');
const { once } = require('node:events');

async function main() {
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (text) => (received += text));
    socket.on('end', () => socket.end(`got ${received.length}`));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = net.connect(server.address().port, '127.0.0.1');
  await once(client, 'connect');
  console.log(client.remoteAddress, client.remotePort === server.address().port, client.readyState);
  client.setNoDelay(true).setKeepAlive(true);
  client.write('x'.repeat(2_000_000));
  client.end('end');
  console.log((await client.toArray()).toString(), client.bytesWritten);
  server.close();

  const path = '/tmp/node.sock';
  const local = net.createServer((socket) => socket.pipe(socket)).listen(path);
  await once(local, 'listening');
  console.log(fs.statSync(path).isSocket());
  const over = net.connect(path);
  over.write('over a unix socket');
  console.log((await once(over, 'data')).toString());
  over.destroy();
  local.close();

  const refused = net.connect(1, '127.0.0.1');
  console.log((await once(refused, 'error'))[0].message);

  const receiver = dgram.createSocket('udp4');
  receiver.bind(0, '127.0.0.1');
  await once(receiver, 'listening');
  const sender = dgram.createSocket('udp4');
  sender.send('a datagram', receiver.address().port, '127.0.0.1');
  const [message, from] = await once(receiver, 'message');
  console.log(message.toString(), from.address, from.size);
  receiver.close();
  sender.close();

  console.log(await dns.promises.lookup('localhost', { family: 4 }), net.isIPv6('::1'));
}

main();
