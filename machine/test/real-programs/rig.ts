// Runs inside a container of the real Docker, and puts the gateway where Linux's own network would
// be: at 127.0.0.11, and at all placeholder addresses. Programs in other containers that share this
// one's network then talk to it as they will talk to it in Cauldron.
//
//   node rig.ts [bridge]     with `bridge`, names are looked up for real, as with cauldron-bridge
import { execFileSync } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import { connectionOf, NodeWayOut } from '../../src/way-out-node.ts';
import { StubGossamer } from '../../src/gossamer-stub.ts';
import { Gateway } from '../../src/outside.ts';
import { Scry } from '../../../scry/src/scry.ts';

// Whoever started this keeps its input open. When they are gone, nobody else would end it.
process.stdin.on('end', () => process.exit()).resume();

// Containers that share a network also share /etc/resolv.conf, and the tests write to it. The
// system's own lookup would ask this program then, and every request of Scry would come back here
// as another one, without an end. So everything here uses the server from before.
const resolver = new dns.promises.Resolver();
resolver.setServers(dns.getServers());
const find = async (name: string) => {
  if (net.isIP(name)) return [{ address: name, family: net.isIP(name) }];
  const addresses = await resolver.resolve4(name).catch((error) => (error.code === 'ENODATA' ? [] : Promise.reject(error)));
  return addresses.map((address: string) => ({ address, family: 4 }));
};
Object.assign(dns.promises, { lookup: find });
Object.assign(dns, {
  lookup(name: string, options: { all?: boolean }, done: (error: Error | null, ...result: unknown[]) => void) {
    find(name).then((all) => (options.all ? done(null, all) : done(null, all[0]!.address, all[0]!.family)), done);
  },
});

const gossamer = new StubGossamer();
const connection = (address: string, names: string[]) =>
  ({ network: 'app', address, prefixLength: 16, gateway: '172.30.0.1', mac: '02:42:ac:1e:00:02', names });
gossamer.addContainer('me', [connection('172.30.0.2', ['me'])]);
gossamer.addContainer('other', [connection('172.30.0.3', ['db', 'postgres'])]);

const gateway = new Gateway(gossamer, {
  scry: new Scry(null),
  bridge: process.argv[2] === 'bridge' ? new NodeWayOut() : null,
  onRefused: ({ message, advice }) => console.log(`REFUSED ${message} ${advice}`),
});

// Linux treats all of these addresses as its own from now on.
execFileSync('ip', ['route', 'add', 'local', '198.18.0.0/15', 'dev', 'lo']);

const NAME_SERVER = { port: 53, address: '127.0.0.11' };
const lookup = async (query: Uint8Array, limit: number) => {
  const start = performance.now();
  const answer = await gateway.lookup({ container: 'me', query, limit });
  if (process.env.VERBOSE) console.log(`LOOKUP ${Buffer.from(query).toString('latin1').replace(/[^\w-]+/g, '.')} ${(performance.now() - start).toFixed(1)} ms`);
  return answer;
};

const packets = dgram.createSocket('udp4', async (query, { port, address }) => {
  const answer = await lookup(query, 1232);
  if (answer) packets.send(answer, port, address);
});
packets.bind(NAME_SERVER);

net.createServer((socket) => {
  let received = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', async (data) => {
    received = Buffer.concat([received, data as Buffer]);
    while (received.length >= 2 && received.length >= 2 + received.readUInt16BE(0)) {
      const length = received.readUInt16BE(0);
      const query = received.subarray(2, 2 + length);
      received = received.subarray(2 + length);
      const answer = await lookup(query, 65535);
      if (!answer) continue;
      const size = Buffer.alloc(2);
      size.writeUInt16BE(answer.length);
      socket.write(Buffer.concat([size, answer]));
    }
  });
}).listen(NAME_SERVER.port, NAME_SERVER.address);

for (const port of [80, 443, 5432]) {
  net.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    socket.on('error', () => {});
    gateway.connection({
      container: 'me',
      to: { address: socket.localAddress!, port },
      name: null,
      from: { address: socket.remoteAddress!, port: socket.remotePort! },
      signal: new AbortController().signal,
      carriedBy: () => {},
      accept: () => connectionOf(socket),
      refuse: () => void socket.resetAndDestroy(),
    });
  }).listen(port, '0.0.0.0', () => port === 5432 && console.log('READY'));
}
