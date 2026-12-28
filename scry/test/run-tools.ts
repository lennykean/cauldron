// Automated real-tool end-to-end tests inside --network none Linux Docker containers:
// - Debian container (cauldron-scry-debian:1):
//     1) Verify --network none (no default route, no eth0)
//     2) git clone from public GitHub repo (minimal --depth 1) via GIT_CONFIG_* env vars
//     3) git push to local HTTPS Git test server (with HTTP Basic auth + Expect: 100-continue)
//     4) npm install of tiny zero-dep package (ms) via npm_config_registry + packument rewriting
//     5) pip install of tiny pure-Python package (six) via PIP_INDEX_URL + Simple API rewriting
//     6) apt-get update over plain http:// on port 80 (unmodified Debian sources)
//     7) Direct HTTPS failure inside container (curl https:// and curl -x http://scry https://)
// - Alpine container (cauldron-scry-alpine:1, started AFTER Debian container is removed):
//     8) apk add of tiny package (tree) via http://scry/https/dl-cdn.alpinelinux.org/...

import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { log, SLACK, startChromeWithScry, withTimeout, type ScrySession } from './harness.ts';
import { startLocalServers } from './local-sites.ts';

const execFileAsync = promisify(execFile);
const ROOT = join(import.meta.dirname, '..');

async function dockerBuildIfNeeded(image: string, dockerfile: string): Promise<void> {
  try {
    await execFileAsync('docker', ['image', 'inspect', image], { timeout: 10_000 });
    log(`  Docker image ${image} already present`);
    return;
  } catch {
    log(`  Building Docker image ${image} from ${dockerfile}...`);
  }
  await new Promise<void>((resolve, reject) => {
    const p = spawn(
      'docker',
      ['build', '-t', image, ...(process.env.CAULDRON_MIRROR ? ['--build-arg', `REGISTRY=${process.env.CAULDRON_MIRROR}`] : []), '-f', join(ROOT, 'docker', dockerfile), join(ROOT, 'docker')],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    p.stdout.on('data', (d: Buffer) => process.stdout.write(d));
    p.stderr.on('data', (d: Buffer) => process.stderr.write(d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`docker build ${image} failed (${code})`))));
  });
}

async function dockerRemoveForce(name: string): Promise<void> {
  await execFileAsync('docker', ['rm', '-f', name], { timeout: 15_000 }).catch(() => {});
}

interface RunningContainer {
  name: string;
  proc: ChildProcess;
  exec: (cmd: string, env?: Record<string, string>, timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>;
  stop: () => Promise<void>;
}

async function startIsolatedContainer(
  name: string,
  image: string,
  session: ScrySession,
  extraHosts: string[],
): Promise<RunningContainer> {
  await dockerRemoveForce(name);

  const hostArgs: string[] = [];
  for (const h of extraHosts) {
    hostArgs.push('--add-host', `${h}:127.0.0.1`);
  }

  const proc = spawn(
    'docker',
    [
      'run', '-i', '--rm',
      '--network', 'none',
      '--cpus=4',
      '--memory=4g',
      '--name', name,
      ...hostArgs,
      image,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );

  // Wait for SCRY_MUX_READY on stderr
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Container ${name} did not report SCRY_MUX_READY`)), 15_000 * SLACK);
    let errBuf = '';
    proc.stderr.on('data', (d: Buffer) => {
      errBuf += d.toString('utf8');
      if (errBuf.includes('SCRY_MUX_READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Container ${name} exited early (${code}): ${errBuf}`));
    });
  });

  session.relay.attachContainer(proc.stdin, proc.stdout);

  const exec = (
    cmd: string,
    env: Record<string, string> = {},
    quietMs = 60_000,
  ): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve, reject) => {
      const args = ['exec'];
      for (const [k, v] of Object.entries(env)) {
        args.push('-e', `${k}=${v}`);
      }
      args.push(name, 'sh', '-c', cmd);

      const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      const timeoutMs = quietMs * SLACK;
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`docker exec timed out after ${timeoutMs}ms: ${cmd}`));
      }, timeoutMs);

      child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });

  const stop = async (): Promise<void> => {
    session.relay.detachContainer();
    try { proc.stdin.end(); } catch {}
    await dockerRemoveForce(name);
  };

  return { name, proc, exec, stop };
}

async function main(): Promise<void> {
  log('=== Starting Scry Real-Tool Container Suite (--network none) ===');

  await withTimeout('build/check cauldron-scry-debian:1 image', 180_000, () =>
    dockerBuildIfNeeded('cauldron-scry-debian:1', 'Dockerfile.debian'),
  );
  await withTimeout('build/check cauldron-scry-alpine:1 image', 120_000, () =>
    dockerBuildIfNeeded('cauldron-scry-alpine:1', 'Dockerfile.alpine'),
  );

  const servers = await withTimeout('start local test servers (incl. local Git Smart HTTP)', 10_000, () =>
    startLocalServers(),
  );
  const session = await withTimeout('start Chrome 159 + Scry MV3 extension', 25_000, () =>
    startChromeWithScry(servers),
  );

  try {
    // === PHASE 1: Debian --network none container ===
    const debian = await withTimeout('start --network none container cauldron-scry-debian-run', 20_000, () =>
      startIsolatedContainer('cauldron-scry-debian-run', 'cauldron-scry-debian:1', session, [
        'scry',
        'deb.debian.org',
        'security.debian.org',
        'a.test',
      ]),
    );

    try {
      // 1. Verify --network none isolation
      await withTimeout('isolation: verify --network none has only loopback and no routes', 10_000, async () => {
        const res = await debian.exec('ip -o link show; echo "---ROUTES---"; ip route show');
        assert.equal(res.code, 0);
        assert.ok(!res.stdout.includes('eth0'), `Unexpected eth0 interface: ${res.stdout}`);
        const routes = res.stdout.split('---ROUTES---')[1]?.trim() ?? '';
        assert.equal(routes, '', `Expected empty routing table, got: ${routes}`);
      });

      // 2. git clone from public site (octocat/Hello-World is only 3 tiny commits, ~3 KB) using ONLY GIT_CONFIG_* env vars
      let clonedSha = '';
      await withTimeout('tool: git clone from GitHub via GIT_CONFIG_* env vars', 45_000, async () => {
        const res = await debian.exec(
          'rm -rf /tmp/hw && git clone https://github.com/octocat/Hello-World.git /tmp/hw && git -C /tmp/hw rev-parse HEAD && cat /tmp/hw/README',
          {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'url.http://scry/https/.insteadOf',
            GIT_CONFIG_VALUE_0: 'https://',
          },
          40_000,
        );
        assert.equal(res.code, 0, `git clone failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /Hello World/i);
        clonedSha = res.stdout.trim().split('\n')[0]!.trim();
        assert.match(clonedSha, /^[0-9a-f]{40}$/);
        log(`  git clone OK: HEAD=${clonedSha}`);
      });

      // 3. git push to local HTTPS test server (git-local.test) with 401 Basic Auth + Expect: 100-continue
      await withTimeout('tool: git push to local HTTPS Git Smart HTTP server', 30_000, async () => {
        const res = await debian.exec(
          'printf \'#!/bin/sh\\ncase "$1" in *Username*) echo gituser;; *) echo gitpass;; esac\\n\' > /tmp/askpass.sh && chmod +x /tmp/askpass.sh && git -C /tmp/hw push https://git-local.test/repo.git HEAD:refs/heads/pushed',
          {
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: 'url.http://scry/https/.insteadOf',
            GIT_CONFIG_VALUE_0: 'https://',
            GIT_ASKPASS: '/tmp/askpass.sh',
            GIT_TERMINAL_PROMPT: '0',
          },
          25_000,
        );
        assert.equal(res.code, 0, `git push failed:\n${res.stdout}\n${res.stderr}`);

        // Verify pushed ref actually landed in the local bare repo with the exact SHA!
        const refFile = join(servers.bareRepoDir, 'refs', 'heads', 'pushed');
        assert.ok(existsSync(refFile), 'Pushed ref file missing in local bare repo!');
        const serverSha = readFileSync(refFile, 'utf8').trim();
        assert.equal(serverSha, clonedSha, `SHA mismatch: server=${serverSha} vs cloned=${clonedSha}`);
        log(`  git push OK: refs/heads/pushed=${serverSha}`);
      });

      // 4. npm install of tiny zero-dependency package (ms)
      await withTimeout('tool: npm install (ms) with registry packument URL rewriting', 45_000, async () => {
        const res = await debian.exec(
          'rm -rf /tmp/npmtest && mkdir -p /tmp/npmtest && cd /tmp/npmtest && echo \'{"name":"t","private":true}\' > package.json && npm install --no-audit --no-fund ms@2.1.3 && node -e "const ms=require(\'ms\'); console.log(\'MS_OK:\'+ms(\'2 days\'))"',
          {
            npm_config_registry: 'http://scry/https/registry.npmjs.org/',
            npm_config_cache: '/tmp/npm-cache',
            npm_config_update_notifier: 'false',
          },
          40_000,
        );
        assert.equal(res.code, 0, `npm install failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /MS_OK:172800000/);
        log('  npm install OK: ms@2.1.3 installed and executed');
      });

      // 5. pip install of tiny pure-Python package (six)
      await withTimeout('tool: pip install (six) with PyPI Simple index URL rewriting', 45_000, async () => {
        const res = await debian.exec(
          'rm -rf /tmp/piptest && mkdir -p /tmp/piptest && pip3 install --break-system-packages --no-cache-dir --disable-pip-version-check --target /tmp/piptest six==1.16.0 && PYTHONPATH=/tmp/piptest python3 -c "import six; print(\'SIX_OK:\' + six.__version__)"',
          {
            PIP_INDEX_URL: 'http://scry/https/pypi.org/simple/',
            PIP_TRUSTED_HOST: 'scry',
          },
          40_000,
        );
        assert.equal(res.code, 0, `pip install failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /SIX_OK:1\.16\.0/);
        log('  pip install OK: six==1.16.0 installed and imported');
      });

      // 6. apt-get update over plain http:// on port 80 (unmodified Debian sources!)
      await withTimeout('tool: apt-get update over plain http:// port 80 (unmodified sources)', 60_000, async () => {
        const res = await debian.exec(
          'apt-get update && ls /var/lib/apt/lists/*_Packages* | head -n 5 && apt-cache show jq | grep -m1 "^Package: jq"',
          {},
          55_000,
        );
        assert.equal(res.code, 0, `apt-get update failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /_Packages/);
        assert.match(res.stdout, /Package: jq/);
        log('  apt-get update OK: Debian package lists populated and queryable over plain HTTP port 80');
      });

      // 7. Direct HTTPS from inside --network none container fails immediately with cauldron-bridge error
      await withTimeout('safety (container): direct HTTPS (curl https:// and CONNECT) fails immediately', 15_000, async () => {
        await session.drainEvents();

        const rTls = await debian.exec('curl -sS --max-time 5 https://a.test/', {}, 10_000);
        assert.notEqual(rTls.code, 0, 'Direct curl https:// must fail!');

        const rConn = await debian.exec('curl -sS --max-time 5 -x http://scry:80 https://a.test/', {}, 10_000);
        assert.notEqual(rConn.code, 0, 'CONNECT proxy attempt must fail!');
        assert.match(rConn.stderr, /403/);

        const evs = await session.drainEvents();
        assert.ok(evs.some((e) => e.kind === 'direct-https' && e.mechanism === 'tls' && e.host === 'a.test'));
        assert.ok(evs.some((e) => e.kind === 'direct-https' && e.mechanism === 'connect' && e.host === 'a.test'));
        log(`  container direct-HTTPS blocked immediately (${evs.length} cauldron-bridge event(s))`);
      });
    } finally {
      await debian.stop();
    }

    // === PHASE 2: Alpine --network none container (run sequentially AFTER Debian is removed) ===
    const alpine = await withTimeout('start --network none container cauldron-scry-alpine-run', 20_000, () =>
      startIsolatedContainer('cauldron-scry-alpine-run', 'cauldron-scry-alpine:1', session, ['scry']),
    );

    try {
      // 8. apk add of tiny package (tree) using Scry HTTPS URL in /etc/apk/repositories
      await withTimeout('tool: apk add (tree) via http://scry/https/dl-cdn.alpinelinux.org/...', 45_000, async () => {
        const res = await alpine.exec(
          'sed -i "s|https://|http://scry/https/|g" /etc/apk/repositories && apk add --no-cache tree && tree --version',
          {},
          40_000,
        );
        assert.equal(res.code, 0, `apk add failed:\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /tree v/i);
        log(`  apk add OK: ${res.stdout.trim().split('\n').at(-1)}`);
      });
    } finally {
      await alpine.stop();
    }

    log('=== ALL SCRY REAL-TOOL CONTAINER TESTS PASSED ===');
  } finally {
    await session.close();
    await servers.close();
  }
}

main().catch((err) => {
  log('FATAL:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
