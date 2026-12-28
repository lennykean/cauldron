// Compares the bridge with a direct connection.
//
//   node test/speed.mjs            the Linux build, in Docker, with curl and ping
//   node test/speed.mjs --windows  the .exe, on this PC, with testclient
//
// Each measurement runs several times. Downloads take turns, and pings run at the same moment, so
// that both variants see the same network. The table shows the median. Other programs that keep the PC busy change the
// results.
//
// The internet varies too much to show small differences, so that row is only a sanity check. The
// other rows need no network outside. "On this PC" shows the most that the bridge can do.
// "Simulated" adds the delay, the limited speed and the losses of a distant server. Both variants
// lose exactly the same packets there, which makes even a small difference visible.

import { execFile, spawn, spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Lab, ORIGIN, freePort } from './lab.mjs';

// The start of an ordinary file on Debian's mirror network.
const HOST = 'deb.debian.org';
const PATH = '/debian/ls-lR.gz';
const PART = 8_000_000;
const OUTSIDE = '1.1.1.1';
const GATEWAY = '10.228.53.1';
const LOCAL_SIZE = 500_000_000;

const execute = promisify(execFile);
const median = (list) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];
const show = (value, unit) => `${value >= 100 ? value.toFixed(0) : value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;

/** Runs both variants in turn, and returns the results by variant. */
function compare(rounds, variants, prepare = () => {}) {
  const results = { direct: [], bridge: [] };
  for (let i = 0; i < rounds; i++) {
    for (const name of i % 2 ? ['bridge', 'direct'] : ['direct', 'bridge']) {
      prepare(i);
      results[name].push(variants[name]());
    }
  }
  return results;
}

const table = [];
function row(name, unit, { direct, bridge }) {
  const [a, b] = [median(direct), median(bridge)];
  const range = (list) => `${show(Math.min(...list), '').trim()}-${show(Math.max(...list), '').trim()}`;
  table.push({
    '': name,
    direct: show(a, unit),
    'through the bridge': show(b, unit),
    difference: unit === 'ms' ? show(b - a, 'ms') : `${((b / a) * 100).toFixed(0)}%`,
    'direct, range': range(direct),
    'bridge, range': range(bridge),
    runs: direct.length,
  });
}

/** Reads round trips in milliseconds from the output of ping. Lost pings are missing there. */
const times = (output) => [...output.matchAll(/time[=<]([\d.]+) ?ms/g)].map((m) => Number(m[1]));

async function measure({ download, ping, local, slowDown }) {
  const { address } = await lookup(HOST, 4);
  const internet = `${address}:80`;
  const get = (address, path, bytes) => ({
    direct: () => download.direct(address, path, bytes),
    bridge: () => download.bridge(address, path, bytes),
  });
  const outside = compare(4, get(internet, PATH, PART));
  const field = (results, name) => ({
    direct: results.direct.map((r) => r[name]),
    bridge: results.bridge.map((r) => r[name]),
  });
  row('download, 8 MB from the internet', 'MB/s', field(outside, 'megabytes_per_second'));

  const fast = compare(5, get(local, '/big'));
  row('download, 500 MB on this PC', 'MB/s', field(fast, 'megabytes_per_second'));

  const small = compare(20, get(local, '/small'));
  row('connect, on this PC', 'ms', field(small, 'connect_ms'));
  row('small request, on this PC', 'ms', {
    direct: small.direct.map((r) => r.seconds * 1000),
    bridge: small.bridge.map((r) => r.seconds * 1000),
  });
  const [direct, bridge] = await Promise.all([ping.direct(OUTSIDE), ping.bridge(OUTSIDE)]);
  row(`ping ${OUTSIDE}`, 'ms', { direct, bridge });
  if (slowDown) {
    for (const [rate, loss] of [['500mbit', '0%'], ['200mbit', '0.05%']]) {
      const distant = compare(6, get(local, '/medium'), (seed) => slowDown(rate, loss, seed));
      const name = `download, simulated: 20 ms, ${rate}, ${loss} loss`;
      row(name, 'MB/s', field(distant, 'megabytes_per_second'));
    }
  }
  console.table(table);
  const link = await ping.link();
  console.log(`A round trip on the link alone takes ${show(median(link), 'ms')} (median of ${link.length} pings to the gateway).`);
}

async function inDocker() {
  const lab = new Lab({ bridge: ['--allow', 'WEB'] });
  process.on('SIGINT', () => { lab.stop(); process.exit(130); });
  try {
    await lab.start();
    lab.web.run('sh', '-c', `truncate -s ${LOCAL_SIZE} /var/www/html/big; truncate -s 10M /var/www/html/medium; echo small > /var/www/html/small`);
    const format = '{"megabytes_per_second":%{speed_download},"connect_ms":%{time_connect},"seconds":%{time_total}}';
    const curl = (from) => (address, path, bytes) => {
      const range = bytes ? ['--range', `0-${bytes - 1}`] : [];
      const output = from.run('curl', '-sS', '-f', '-o', '/dev/null', ...range, '-H', `Host: ${HOST}`, '-w', format, `http://${address}${path}`);
      const result = JSON.parse(output);
      result.megabytes_per_second /= 1e6;
      result.connect_ms *= 1000;
      return result;
    };
    const ping = (from, count, pause) => async (address) => {
      const { stdout } = await execute('docker', ['exec', from.name, 'ping', '-c', String(count), '-i', String(pause), address]);
      return times(stdout);
    };
    const [load] = lab.server.run('cat', '/proc/loadavg').split(' ');
    console.log(`Docker has ${lab.server.run('nproc')} CPUs. Its load average before the test is ${load}.`);
    await measure({
      download: { direct: curl(lab.server), bridge: curl(lab.client) },
      ping: {
        direct: ping(lab.server, 100, 0.1),
        bridge: ping(lab.client, 100, 0.1),
        link: () => ping(lab.client, 100, 0.02)(GATEWAY),
      },
      local: lab.web.address,
      slowDown: (rate, loss, seed) =>
        lab.web.run(
          'tc', 'qdisc', 'replace', 'dev', 'eth0', 'root', 'netem',
          'delay', '20ms', 'rate', rate, 'loss', loss, 'limit', '20000', 'seed', String(seed),
        ),
    });
  } finally {
    lab.stop();
  }
}

async function onWindows() {
  const dist = fileURLToPath(new URL('../dist/windows/', import.meta.url));
  const token = 'token-for-the-speed-test';
  const port = await freePort();
  const run = (program, ...args) => {
    const { status, stdout, stderr } = spawnSync(program, args, { encoding: 'utf8', windowsHide: true });
    if (status !== 0) throw new Error(`${args.join(' ')}: ${stderr || stdout}`);
    return stdout.trim();
  };
  // The web server is a separate process, because spawnSync blocks this one.
  const webPort = await freePort();
  const web = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', String(webPort)], {
    stdio: 'ignore',
    windowsHide: true,
  });
  const bridge = spawn(
    `${dist}cauldron-bridge.exe`,
    ['--port', String(port), '--origin', ORIGIN, '--allow', '127.0.0.1'],
    { env: { ...process.env, CAULDRON_BRIDGE_TOKEN: token }, stdio: 'ignore', windowsHide: true },
  );
  try {
    await sleep(1000);
    const link = ['--to', `127.0.0.1:${port}`, '--origin', ORIGIN, '--token', token];
    const client = `${dist}testclient.exe`;
    const ping = async (address, count, pause) => {
      const { stdout } = await execute(client, ['ping', ...link, address, String(count), String(pause)], { windowsHide: true });
      return stdout.trim().split(/\s+/).filter((time) => time !== 'lost').map(Number);
    };
    await measure({
      download: {
        direct: (address, path, bytes = '') =>
          JSON.parse(run(client, 'direct', address, HOST, path, ...(bytes ? [String(bytes)] : []))),
        bridge: (address, path, bytes = '') =>
          JSON.parse(run(client, 'fetch', ...link, address, HOST, path, ...(bytes ? [String(bytes)] : []))),
      },
      ping: {
        // Windows sends one ping per second, and rounds to whole milliseconds. This few pings can
        // easily be off by a few milliseconds.
        direct: async (address) => times((await execute('ping', ['-n', '20', address], { windowsHide: true })).stdout),
        bridge: (address) => ping(address, 20, 1000),
        link: () => ping(GATEWAY, 100, 20),
      },
      local: `127.0.0.1:${webPort}`,
    });
  } finally {
    bridge.kill();
    web.kill();
  }
}

/** A web server with a large and a small file. */
function serve(port) {
  const block = Buffer.alloc(1 << 20);
  http
    .createServer((request, response) => {
      if (request.url !== '/big') return response.end('small\n');
      response.writeHead(200, { 'Content-Length': LOCAL_SIZE });
      let left = LOCAL_SIZE;
      const send = () => {
        while (left > 0) {
          const part = block.subarray(0, Math.min(left, block.length));
          left -= part.length;
          if (!response.write(part)) return response.once('drain', send);
        }
        response.end();
      };
      send();
    })
    .listen(port, '127.0.0.1');
}

if (process.argv[2] === '--serve') {
  serve(Number(process.argv[3]));
} else {
  const windows = process.argv.includes('--windows');
  console.log(windows ? 'The Windows .exe on this PC' : 'The Linux build in Docker');
  await (windows ? onWindows() : inDocker());
}
