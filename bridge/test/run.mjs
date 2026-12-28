// Shows that ordinary programs work through the bridge, and that it refuses what it should.
//
//   node test/run.mjs            the Linux build, in Docker
//   node test/run.mjs --windows  the .exe, on this PC
//   node test/run.mjs --macos    the macOS build, on this Mac
//
// Build first with "node build.mjs", or with "node build.mjs macos" on a Mac.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { getServers } from 'node:dns';
import http from 'node:http';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Lab, ORIGIN, freePort, native } from './lab.mjs';

const [webPort, udpPort] = native ? [await freePort(), await freePort()] : [8080, 5353];
const lab = new Lab({
  bridge: ['--allow', 'WEB'],
  publish: [`${webPort}:80`, `${udpPort}:5353/udp`],
});
const { client, server, web } = lab;

/** Thrown by a check that cannot show anything here. */
class Skip extends Error {}

const count = { ok: 0, FAILED: 0, skipped: 0 };
async function check(name, test) {
  const start = performance.now();
  let detail, result = 'ok';
  try {
    detail = await test();
  } catch (error) {
    result = error instanceof Skip ? 'skipped' : 'FAILED';
    detail = error.message;
  }
  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  count[result]++;
  console.log(`${result.padEnd(7)} ${seconds.padStart(4)}s  ${name}${detail ? `: ${detail}` : ''}`);
}

/** Fetches a page from a published port, from outside the client. */
async function fromOutside(path) {
  const url = `http://127.0.0.1:${webPort}${path}`;
  if (!native) return server.run('curl', '-sS', '--max-time', '20', url);
  return new Promise((resolve, reject) => {
    http.get(url, { timeout: 20000 }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part)).on('error', reject);
      response.on('end', () => resolve(Buffer.concat(parts).toString('latin1').trim()));
    }).on('error', reject);
  });
}

/** Opens many connections to the published port, and then fetches the page on each of them. */
async function manyVisits(number) {
  // macOS only lets 128 connections wait until a program accepts them. When the PC is busy, it resets
  // some of the others.
  const atOnce = native === 'macos' ? 100 : number;
  const visits = [];
  while (visits.length < number) {
    // Connections are accepted in order. An answer to a later one shows that none is waiting.
    if (visits.length > 0) await fromOutside('/');
    visits.push(...await Promise.all(Array.from({ length: atOnce }, () => new Promise((resolve, reject) => {
      const socket = connect(webPort, '127.0.0.1', () => resolve(socket)).on('error', reject);
    }))));
  }
  return Promise.all(visits.map((socket) => new Promise((resolve, reject) => {
    let answer = '';
    socket.on('data', (data) => (answer += data)).on('error', reject);
    socket.on('close', () => resolve(answer.trim().split('\n').at(-1)));
    socket.write('GET / HTTP/1.0\r\n\r\n');
  })));
}

/** Whether a server accepts connections from this PC, without the bridge. */
const accepts = (host, port) => new Promise((resolve) => {
  const socket = connect({ host, port, timeout: 2000 });
  for (const event of ['connect', 'error', 'timeout']) {
    socket.on(event, () => {
      socket.destroy();
      resolve(event === 'connect');
    });
  }
});

const sha256 = (text) => createHash('sha256').update(text, 'latin1').digest('hex');
/** The words that curl prints when a connection attempt fails at once. */
const refused = ({ status, output }) => {
  assert.equal(status, 7, output);
  const milliseconds = Number(output.match(/after (\d+) ms/)?.[1]);
  assert.ok(milliseconds < 2000, `took ${milliseconds} ms`);
  return `refused after ${milliseconds} ms`;
};

async function everything() {
  const names = { windows: 'Windows .exe on this PC', macos: 'macOS build on this Mac' };
  console.log(`\nThe bridge is the ${names[native] ?? 'Linux build in Docker'}.`);
  console.log(`The client got ${JSON.stringify(lab.welcome)}\n`);

  await check('the client has no other network', () => {
    const devices = client.run('ls', '/sys/class/net').split(/\s+/).filter((d) => d !== 'lo' && d !== 'tun0');
    assert.deepEqual(devices.filter((d) => client.run('cat', `/sys/class/net/${d}/operstate`) !== 'down'), []);
    assert.match(client.run('ip', 'route'), /^default via 10\.228\.53\.1 dev tun0/);
  });

  console.log('\nOutgoing');
  await check('DNS lookup', () => {
    const answer = client.run('dig', '+short', 'example.com');
    assert.match(answer, /^\d+\.\d+\.\d+\.\d+$/m);
    return answer.split('\n').join(', ');
  });
  await check('DNS lookup over TCP', () => {
    assert.match(client.run('dig', '+tcp', '+short', 'example.com'), /^\d+\.\d+\.\d+\.\d+$/m);
  });
  await check('curl to an https site', () => {
    const format = 'HTTP %{http_code}, certificate check %{ssl_verify_result}, connected to %{remote_ip}';
    const output = client.run('curl', '-sS', '--max-time', '20', '-o', '/dev/null', '-w', format, 'https://example.com/');
    assert.match(output, /^HTTP 200, certificate check 0,/);
    return output;
  });
  await check('ping to an outside address', () => {
    const output = client.run('ping', '-c', '3', '-i', '0.3', '1.1.1.1');
    assert.match(output, / 0% packet loss/);
    return output.split('\n').at(-1);
  });
  await check('UDP to an outside address', () => {
    assert.match(client.run('dig', '+short', '@1.1.1.1', 'example.com'), /^\d+\.\d+\.\d+\.\d+$/m);
  });
  await check('apt-get update', () => {
    const output = client.run('apt-get', 'update');
    assert.doesNotMatch(output, /^(Err|W|E):/m);
    return output.match(/^Fetched.*$/m)[0];
  });

  console.log('\nPublished ports');
  const page = 'hello from the client';
  client.run('sh', '-c', `echo '${page}' > /var/www/html/index.html; nginx`);
  await check(`nginx in the client, from ${native ? 'this PC' : 'outside'} at 127.0.0.1:${webPort}`, async () => {
    assert.equal(await fromOutside('/'), page);
  });
  await check('20 MB of random data arrive unchanged', async () => {
    client.run('sh', '-c', 'head -c 20000000 /dev/urandom | base64 -w 0 > /var/www/html/random');
    const [expected] = client.run('sha256sum', '/var/www/html/random').split(' ');
    assert.equal(sha256(await fromOutside('/random')), expected);
  });
  await check('1000 connections at the same time', async () => {
    // All of them open first. Then each one asks for the page.
    const answers = native
      ? await manyVisits(1000)
      : server.run('bash', '-c', String.raw`
          for i in {1..1000}; do exec {fd}<>/dev/tcp/127.0.0.1/${webPort} || exit; all="$all $fd"; done
          for fd in $all; do printf 'GET / HTTP/1.0\r\n\r\n' >&$fd; done
          for fd in $all; do tail -n 1 <&$fd; done`).split('\n');
    assert.equal(answers.length, 1000);
    assert.deepEqual([...new Set(answers)], [page]);
  });
  await check('UDP', async () => {
    client.background('sh', '-c', 'echo pong | nc -u -l -p 5353 -w 5 > /tmp/udp');
    await sleep(300);
    const answer = native
      ? await new Promise((resolve, reject) => {
          const socket = createSocket('udp4');
          const timer = setTimeout(() => reject(new Error('no answer')), 5000);
          socket.once('message', (data) => { clearTimeout(timer); socket.close(); resolve(String(data).trim()); });
          socket.send('ping\n', udpPort, '127.0.0.1');
        })
      : server.run('sh', '-c', `echo ping | nc -u -w 2 127.0.0.1 ${udpPort}`);
    assert.equal(answer, 'pong');
    assert.equal(client.run('cat', '/tmp/udp'), 'ping');
  });
  await check('a port that is in use is reported, and the others still work', () => {
    const [line] = lab.testclient('probe', {}, '--publish', `${webPort}:80`, '--publish', '0:80');
    const [taken, free] = JSON.parse(line).ports;
    assert.equal(taken.error, 'the port is already in use');
    assert.ok(!free.error && free.host_port > 0);
  });
  await check('ports can change while connected', () => {
    const publish = (type, host_port) => JSON.stringify({ type, ports: [{ host_port, client_port: 80 }] });
    const [, opened] = lab.testclient('probe', {}, '--then', publish('publish', 0));
    assert.equal(JSON.parse(opened).type, 'published');
    const [, closed] = lab.testclient('probe', {}, '--then', publish('unpublish', 1));
    assert.equal(JSON.parse(closed).ports[0].error, 'the port is not published');
  });

  console.log('\nRefused');
  const probe = (options, ...more) => JSON.parse(lab.testclient('probe', options, ...more)[0]);
  await check('a wrong token', () => {
    const answer = probe({ token: 'wrong-token-0123456789' });
    assert.deepEqual(answer, { close: 4401, reason: 'wrong token' });
  });
  await check('no token', () => {
    assert.deepEqual(probe({ token: null }), { close: 4401, reason: 'wrong token' });
  });
  await check('a foreign Origin, with the right token', () => {
    for (const origin of ['https://evil.example', `${ORIGIN}.evil.example`, 'http://cauldron.test', 'null']) {
      assert.deepEqual(probe({ origin }), { http: 403 }, origin);
    }
  });
  await check('no Origin, with the right token', () => {
    assert.deepEqual(probe({ origin: null }), { http: 403 });
  });
  await check('a foreign Host, as in a DNS rebinding attack', () => {
    assert.deepEqual(probe({}, '--host', `evil.example:${lab.port}`), { http: 403 });
  });
  await check('a client that speaks another version', () => {
    assert.equal(probe({}, '--first', '{"type":"hello","version":2}').close, 4426);
  });
  await check('private and link-local destinations', () => {
    for (const address of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1']) {
      refused(client.try('curl', '-sS', '--max-time', '5', `http://${address}/`));
    }
    const { status, output } = client.try('ping', '-c', '1', '-W', '2', '192.168.1.1');
    assert.equal(status, 1);
    assert.match(output, /Packet filtered/);
  });
  // The bridge itself listens on 127.0.0.1, so this is a port that really is open.
  await check('loopback destinations', () => {
    const lines = lab.testclient('packet', {}, `127.0.0.1:${lab.port}`, `127.1.2.3:${lab.port}`, `0.0.0.0:${lab.port}`);
    for (const line of lines) assert.match(line, / icmp 3\/13$/);
    return 'prohibited (ICMP 3/13)';
  });
  await check('a private server that the bridge itself can reach', async () => {
    let target = `${server.address}:80`;
    if (native) {
      // This PC cannot reach containers, but its name server often has a private address.
      const address = getServers().find((it) => /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(it));
      if (!address || !(await accepts(address, 53))) {
        throw new Skip('this PC has no such name server, so a refusal would prove nothing');
      }
      target = `${address}:53`;
    } else {
      assert.match(server.run('curl', '-sSI', `http://${target}/`), /200 OK/);
    }
    return refused(client.try('curl', '-sS', '--max-time', '5', `http://${target}/`));
  });
  await check("a public address that belongs to the bridge's own machine, as on a server", () => {
    if (native) throw new Skip('adding an address needs administrator rights');
    const address = '11.22.33.44';
    server.run('ip', 'addr', 'add', address, 'dev', 'lo');
    assert.match(server.run('curl', '-sSI', `http://${address}/`), /200 OK/);
    return refused(client.try('curl', '-sS', '--max-time', '5', `http://${address}/`));
  });
  await check('a name that leads to a loopback address', () => {
    // The name is public, and exists for this kind of test.
    const name = 'localtest.me';
    const control = server.run('dig', '+short', name);
    if (control !== '127.0.0.1') throw new Skip('the name does not resolve without the bridge either');
    const answer = client.run('dig', name);
    assert.match(answer, /status: NOERROR/);
    assert.match(answer, /ANSWER: 0/);
    const [, reason] = answer.match(/Blocked\): \((.*)\)$/m);
    assert.equal(client.try('curl', '-sS', '--max-time', '5', `http://${name}/`).status, 6);
    return reason;
  });
  await check('a name that is mapped to a private address without DNS', () =>
    refused(client.try('curl', '-sS', '--max-time', '5', '--resolve', 'example.com:80:10.0.0.1', 'http://example.com/')));

  if (!native) {
    console.log('\nAllowed with --allow');
    await check('a private web server', () => {
      assert.match(client.run('curl', '-sSI', '--max-time', '5', `http://${web.address}/`), /200 OK/);
    });
    await check('a closed port there is refused at once, as without the bridge', () =>
      refused(client.try('curl', '-sS', '--max-time', '5', `http://${web.address}:81/`)));
  }

  console.log('\nAfterwards');
  await check('the bridge has not crashed, and still works', async () => {
    // Other checks keep this process busy. Give it time to read what a native bridge printed.
    await sleep(300);
    assert.match(lab.log, /blocked 10\.0\.0\.1: it is a private address/);
    assert.doesNotMatch(lab.log, /panicked/);
    assert.notEqual(client.run('dig', '+short', 'example.com'), '');
  });
}

try {
  await lab.start();
  await everything();
} catch (error) {
  console.error(error);
  count.FAILED++;
} finally {
  if (process.argv.includes('--log')) console.log(`\nThe bridge's log:\n${lab.log}`);
  lab.stop();
}
console.log(`\n${count.ok} passed, ${count.FAILED} failed, ${count.skipped} skipped.`);
process.exitCode = count.FAILED ? 1 : 0;
