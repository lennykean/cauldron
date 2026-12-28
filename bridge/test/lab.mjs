// Sets up a bridge and a client for the tests.
//
// The client is a Linux container without a network. Its only way out is a TUN device, and
// testclient relays the packets between that device and the bridge. Whatever works in there works
// through the bridge.
//
// The bridge only listens on 127.0.0.1, which another container cannot reach. The "server"
// container has a network. It connects to the bridge and passes the open connection to the client
// through a socket file on a shared volume. See testclient/src/relay.rs.
//
//   Linux:           the bridge runs in the server container.
//   Windows, macOS:  the bridge runs on this PC itself, and the server container only passes the
//                    connection on.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// With different names, several tests can run at the same time.
const PREFIX = `cauldron-${process.env.CAULDRON_LAB ?? 'bridge-test'}-`;
const IMAGE = 'cauldron-bridge-test';
const VOLUME = `${PREFIX}run`;
const SOCKET = '/run/bridge/dial.sock';
const TESTCLIENT = '/opt/bridge/testclient';

export const ORIGIN = 'https://cauldron.test';

/** "windows" or "macos" if the bridge runs on this PC itself, or undefined if it runs in Docker. */
export const native = ['windows', 'macos'].find((system) => process.argv.includes(`--${system}`));
/** Where the programs for this PC are. */
export const program = (name) => `${root}dist/${native}/${name}${native === 'windows' ? '.exe' : ''}`;

/** Starts the bridge on this PC. */
export function startBridge(token, options, stdio) {
  const settings = { env: { ...process.env, CAULDRON_BRIDGE_TOKEN: token }, stdio, windowsHide: true };
  if (native === 'windows') return spawn(program('cauldron-bridge'), options, settings);
  // Node raises the limit for open files, and the programs that it starts inherit that. Give the
  // bridge what it gets in a terminal on a Mac.
  const command = ['-c', 'ulimit -S -n 256; exec "$0" "$@"', program('cauldron-bridge'), ...options];
  return spawn('/bin/sh', command, settings);
}

/** Runs docker and returns what it printed. Throws if it fails. */
function docker(...args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 600_000 });
  if (result.status !== 0) {
    throw new Error(`docker ${args[0]}: ${(result.stderr || result.stdout || String(result.error)).trim()}`);
  }
  return result.stdout.trim();
}

/** A running container. */
class Container {
  constructor(name) {
    this.name = PREFIX + name;
  }

  start(options, ...command) {
    docker(
      'run', '--rm', '--detach', '--name', this.name, '--cpus', '4', '--memory', '4g',
      '--volume', `${root}dist/linux:/opt/bridge:ro`,
      '--volume', `${VOLUME}:/run/bridge`,
      ...options, IMAGE,
      // The log goes away with the container, so it stays a little longer than its program. The time
      // limit ends what a test leaves behind when it is stopped by force.
      'sh', '-c', 'timeout 3600 "$@"; sleep 10', 'sh', ...command,
    );
    return this;
  }

  /** Runs a command. Returns its exit code and everything it printed. */
  try(...command) {
    const result = spawnSync('docker', ['exec', this.name, ...command], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      timeout: 120_000,
    });
    return { status: result.status, output: (result.stdout + result.stderr).trim() };
  }

  /** Runs a command that must work, and returns what it printed. */
  run(...command) {
    const { status, output } = this.try(...command);
    if (status !== 0) throw new Error(`${command.join(' ')}\nexit code ${status}: ${output}`);
    return output;
  }

  /** Runs a command without waiting for it. */
  background(...command) {
    docker('exec', '--detach', this.name, ...command);
  }

  get address() {
    return docker('inspect', '--format', '{{.NetworkSettings.Networks.bridge.IPAddress}}', this.name);
  }

  get log() {
    const { stdout, stderr } = spawnSync('docker', ['logs', this.name], { encoding: 'utf8' });
    return stdout + stderr;
  }
}

/** Finds a port on 127.0.0.1 that nothing uses. */
export async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function until(what, ready) {
  for (let i = 0; i < 100; i++) {
    const result = ready();
    if (result) return result;
    await sleep(100);
  }
  throw new Error(`waited too long for ${what}`);
}

export class Lab {
  /**
   * @param {object} options
   * @param {string[]} [options.bridge] more options for the bridge
   * @param {string[]} [options.publish] ports, as in Docker
   */
  constructor({ bridge = [], publish = [] } = {}) {
    Object.assign(this, { options: bridge, publish });
    this.token = randomBytes(16).toString('hex');
    this.web = new Container('web');
    this.server = new Container('server');
    this.client = new Container('client');
    this.nativeLog = '';
  }

  async start() {
    const linux = (name) => `${root}dist/linux/${name}`;
    for (const file of [native ? program('cauldron-bridge') : linux('cauldron-bridge'), linux('testclient')]) {
      if (!existsSync(file)) {
        throw new Error(`${file} is missing. Run "node build.mjs${native === 'macos' ? ' macos' : ''}" first`);
      }
    }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGALRM']) {
      process.on(signal, () => { this.stop(); process.exit(1); });
    }
    this.stop();
    docker(
      'build', '--quiet', '--tag', IMAGE, '--build-arg', 'CAULDRON_MIRROR',
      '--file', `${root}docker/test.Dockerfile`, `${root}docker`,
    );
    docker('volume', 'create', VOLUME);

    // A web server on Docker's own network, which counts as a private address.
    // NET_ADMIN lets the speed test slow it down.
    this.web.start(['--cap-add', 'NET_ADMIN'], 'nginx', '-g', 'daemon off;');
    const options = ['--origin', ORIGIN, '--verbose', ...this.options.map((o) => o.replace('WEB', this.web.address))];

    let dialTo;
    if (native) {
      this.port = await freePort();
      this.bridge = startBridge(this.token, ['--port', String(this.port), ...options], ['ignore', 'ignore', 'pipe']);
      this.bridge.on('error', (error) => (this.nativeLog += `${error}\n`));
      this.bridge.stderr.setEncoding('utf8').on('data', (text) => (this.nativeLog += text));
      this.server.start([], 'nginx', '-g', 'daemon off;');
      dialTo = `host.docker.internal:${this.port}`;
    } else {
      this.port = 22853;
      this.server.start(
        // NET_ADMIN only lets a test add an address. The bridge needs no rights.
        ['--env', `CAULDRON_BRIDGE_TOKEN=${this.token}`, '--cap-add', 'NET_ADMIN'],
        '/opt/bridge/cauldron-bridge', ...options,
      );
      this.server.run('nginx');
      dialTo = `127.0.0.1:${this.port}`;
    }
    await until('the bridge', () => this.log.includes('Listening') || (this.bridge?.exitCode ?? null) !== null);
    if (!this.log.includes('Listening')) throw new Error(`the bridge did not start:\n${this.log}`);

    this.server.background(TESTCLIENT, 'dial', '--socket', SOCKET, '--to', dialTo);
    await until('the dial helper', () => this.server.try('test', '-S', SOCKET).status === 0);
    this.client.start(
      ['--network', 'none', '--cap-add', 'NET_ADMIN', '--device', '/dev/net/tun'],
      TESTCLIENT, 'relay', ...this.connection(), ...this.publish.flatMap((p) => ['--publish', p]),
    );
    const welcome = await until('the client', () => {
      if (this.client.log.includes('error:')) throw new Error(this.client.log);
      return this.client.log.match(/^\{.*"welcome".*$/m);
    });
    this.welcome = JSON.parse(welcome[0]);
    return this;
  }

  /** Options that let testclient connect. */
  connection({ origin = ORIGIN, token = this.token } = {}) {
    return [
      '--socket', SOCKET, '--to', `127.0.0.1:${this.port}`,
      ...(origin ? ['--origin', origin] : []), ...(token ? ['--token', token] : []),
    ];
  }

  /** Makes a second connection to the bridge, and returns the lines that it prints. */
  testclient(command, options, ...more) {
    return this.server.run(TESTCLIENT, command, ...this.connection(options), ...more).split('\n');
  }

  /** What the bridge printed. */
  get log() {
    return native ? this.nativeLog : this.server.log;
  }

  stop() {
    this.bridge?.kill();
    for (const { name } of [this.client, this.server, this.web]) {
      spawnSync('docker', ['rm', '--force', name]);
    }
    spawnSync('docker', ['volume', 'rm', '--force', VOLUME]);
  }
}
