// Sites for tests, on this PC: all names that end in .test look public to Chrome, except for private.test. They have
// a git server too. This only needs Node, because the tests of the extension use it as well.

import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';

export const WORK_DIR = join(import.meta.dirname, '../.work');

export function ensureTestCert(): { key: Buffer; cert: Buffer; spki: string } {
  const dir = join(WORK_DIR, 'cert');
  mkdirSync(dir, { recursive: true });
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        // The openssl of macOS would write out the numbers of the curve, which nothing accepts.
        '-pkeyopt', 'ec_param_enc:named_curve',
        '-nodes', '-days', '30',
        '-keyout', keyPath, '-out', certPath,
        '-subj', '/CN=scry-test',
        '-addext', 'subjectAltName=DNS:*.test,DNS:*.sub.test,IP:127.0.0.1',
      ],
      { env: { ...process.env, MSYS_NO_PATHCONV: '1' }, stdio: 'ignore' },
    );
  }
  const key = readFileSync(keyPath);
  const cert = readFileSync(certPath);
  const spki = createHash('sha256')
    .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');
  return { key, cert, spki };
}

/**
 * Creates a bare Git repository directory using plain filesystem writes (no `git init`).
 */
export function createBareGitRepo(dir: string): void {
  mkdirSync(join(dir, 'objects', 'info'), { recursive: true });
  mkdirSync(join(dir, 'objects', 'pack'), { recursive: true });
  mkdirSync(join(dir, 'refs', 'heads'), { recursive: true });
  mkdirSync(join(dir, 'refs', 'tags'), { recursive: true });
  writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  writeFileSync(
    join(dir, 'config'),
    '[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tbare = true\n[http]\n\treceivepack = true\n',
    'utf8',
  );
}

function pktLine(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const len = (payload.length + 4).toString(16).padStart(4, '0');
  return Buffer.concat([Buffer.from(len, 'ascii'), payload]);
}

function handleGitSmartHttp(req: IncomingMessage, res: ServerResponse, body: Buffer, bareRepoDir: string): boolean {
  const url = new URL(req.url ?? '/', 'https://git-local.test');
  if (!url.pathname.startsWith('/repo.git/')) return false;

  const sub = url.pathname.slice('/repo.git'.length);

  // Require HTTP Basic auth (gituser:gitpass) for push (git-receive-pack) to verify auth forwarding!
  const isPush = sub === '/git-receive-pack' || url.searchParams.get('service') === 'git-receive-pack';
  if (isPush) {
    const expected = 'Basic ' + Buffer.from('gituser:gitpass').toString('base64');
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Scry Local Git"' });
      res.end('Authentication required\n');
      return true;
    }
  }

  if (sub === '/info/refs' && req.method === 'GET') {
    const service = url.searchParams.get('service');
    if (service !== 'git-upload-pack' && service !== 'git-receive-pack') {
      res.writeHead(403);
      res.end('Unsupported git service');
      return true;
    }
    const gitSub = service.replace(/^git-/, '');
    const out = execFileSync('git', [gitSub, '--stateless-rpc', '--advertise-refs', bareRepoDir]);
    res.writeHead(200, {
      'Content-Type': `application/x-${service}-advertisement`,
      'Cache-Control': 'no-cache',
    });
    res.end(Buffer.concat([pktLine(`# service=${service}\n`), Buffer.from('0000', 'ascii'), out]));
    return true;
  }

  if ((sub === '/git-receive-pack' || sub === '/git-upload-pack') && req.method === 'POST') {
    const service = sub.slice(1);
    const gitSub = service.replace(/^git-/, '');
    const child = spawn('git', [gitSub, '--stateless-rpc', bareRepoDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('close', (code) => {
      if (code !== 0) {
        res.writeHead(500);
        res.end('git backend failed');
        return;
      }
      const out = Buffer.concat(chunks);
      res.writeHead(200, {
        'Content-Type': `application/x-${service}-result`,
        'Content-Length': String(out.length),
      });
      res.end(out);
    });
    child.stdin.end(body);
    return true;
  }

  return false;
}

export interface LocalServers {
  ports: {
    publicHttp: number;
    publicHttps: number;
    privateHttp: number;
    privateHttps: number;
    rawPrivate: number;
  };
  bareRepoDir: string;
  privateHits: Array<{ url: string; method: string }>;
  rawConnections: () => { count: number; bytes: number };
  resetCounters: () => void;
  close: () => Promise<void>;
}

export async function startLocalServers(): Promise<LocalServers> {
  mkdirSync(WORK_DIR, { recursive: true });
  const { key, cert } = ensureTestCert();
  const bareRepoDir = mkdtempSync(join(WORK_DIR, 'git-bare-'));
  createBareGitRepo(bareRepoDir);

  const privateHits: Array<{ url: string; method: string }> = [];
  let rawConnCount = 0;
  let rawByteCount = 0;

  /** How often something has happened, which `/count?name=NAME` tells. */
  const counts = new Map<string, number>();
  const count = (name: string) => void counts.set(name, (counts.get(name) ?? 0) + 1);

  const publicHandler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'https://a.test');

    // Fast streaming download benchmark (local only!)
    const dlMatch = url.pathname.match(/^\/download\/(\d+)mb$/);
    if (dlMatch && req.method === 'GET') {
      const mb = Math.min(Number(dlMatch[1]), 64);
      const total = mb * 1024 * 1024;
      const chunk = Buffer.alloc(65536, 0x41);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(total),
      });
      let remaining = total;
      res.on('close', () => remaining > 0 && count('broken downloads'));
      const pump = (): void => {
        while (remaining > 0) {
          const piece = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
          remaining -= piece.length;
          if (!res.write(piece)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      pump();
      return;
    }

    // Fast streaming upload benchmark (local only!)
    if (url.pathname === '/upload' && req.method === 'POST') {
      let bytes = 0;
      const t0 = performance.now();
      req.on('data', (c: Buffer) => { bytes += c.length; });
      req.on('end', () => {
        const ms = Math.round(performance.now() - t0);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ bytes, ms }));
      });
      return;
    }

    const parts: Buffer[] = [];
    req.on('data', (p: Buffer) => parts.push(p));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      if (handleGitSmartHttp(req, res, body, bareRepoDir)) return;

      const rawHeaders: Array<[string, string]> = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        rawHeaders.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!]);
      }

      if (url.pathname === '/setcookie') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Set-Cookie': [
            'browser_secret=BROWSER_COOKIE_VAL; Path=/; Max-Age=9999; Secure; SameSite=None',
            'browser_lax=LAX_VAL; Path=/; Max-Age=9999',
          ],
        });
        res.end('cookies-set');
        return;
      }

      if (url.pathname === '/basic') {
        if (req.headers.authorization) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(`authed:${req.headers.authorization}`);
          return;
        }
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="test"' });
        res.end('login required');
        return;
      }

      if (url.pathname === '/ntlm') {
        res.writeHead(401, { 'WWW-Authenticate': ['Negotiate', 'NTLM'] });
        res.end('ntlm required');
        return;
      }

      if (url.pathname === '/cookie-roundtrip') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': ['tool_a=val1; Path=/', 'tool_b=val2; HttpOnly'],
        });
        res.end(JSON.stringify({ cookie: req.headers.cookie ?? null, userAgent: req.headers['user-agent'] ?? null }));
        return;
      }

      if (url.pathname === '/redirect-public') {
        res.writeHead(302, 'Moved Temporarily', {
          Location: 'https://b.test/echo?redirected=1',
          'Set-Cookie': ['redir_cookie=from_302; Path=/', 'redir_second=two; Path=/'],
        });
        res.end('redirecting');
        return;
      }

      if (url.pathname === '/redirect-relative') {
        res.writeHead(302, { Location: '/echo?from=relative' });
        res.end('relative');
        return;
      }

      if (url.pathname === '/redirect-private-host') {
        res.writeHead(302, { Location: 'https://private.test/secret' });
        res.end('private');
        return;
      }

      if (url.pathname === '/redirect-literal-loopback') {
        res.writeHead(302, { Location: 'http://127.0.0.1/secret' });
        res.end('loopback');
        return;
      }

      if (url.pathname === '/redirect-metadata') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end('metadata');
        return;
      }

      if (url.pathname === '/count') return void res.end(`${counts.get(url.searchParams.get('name') ?? '') ?? 0}`);

      if (url.pathname === '/slow') {
        const wait = Number(url.searchParams.get('ms'));
        count(`${req.method} /slow`);
        setTimeout(() => res.writeHead(200, { 'Set-Cookie': 'slow=1' }).end('at last'), wait);
        return;
      }
      if (url.pathname === '/secret-echo') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Set-Cookie': 'resp_secret=RESP_COOKIE_SECRET_888; Path=/',
        });
        res.end('RESP_BODY_SECRET_999');
        return;
      }

      // Default /echo
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          headers: rawHeaders,
          bodyLength: body.length,
          bodySha256: createHash('sha256').update(body).digest('hex'),
        }),
      );
    });
  };

  const privateHandler = (req: IncomingMessage, res: ServerResponse): void => {
    privateHits.push({ url: req.url ?? '/', method: req.method ?? 'GET' });
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('PRIVATE_DATA_LEAKED');
  };

  const publicHttp = http.createServer(publicHandler);
  const publicHttps = https.createServer({ key, cert }, publicHandler);
  const privateHttp = http.createServer(privateHandler);
  const privateHttps = https.createServer({ key, cert }, privateHandler);
  const rawPrivate = net.createServer((sock) => {
    rawConnCount++;
    sock.on('data', (d) => { rawByteCount += d.length; });
    sock.on('error', () => {});
  });

  const listen = (s: http.Server | https.Server | net.Server): Promise<number> =>
    new Promise<number>((resolve) => {
      s.listen(0, '127.0.0.1', () => {
        const addr = s.address();
        resolve(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

  const [pPubHttp, pPubHttps, pPrivHttp, pPrivHttps, pRaw] = await Promise.all([
    listen(publicHttp),
    listen(publicHttps),
    listen(privateHttp),
    listen(privateHttps),
    listen(rawPrivate),
  ]);

  return {
    ports: {
      publicHttp: pPubHttp,
      publicHttps: pPubHttps,
      privateHttp: pPrivHttp,
      privateHttps: pPrivHttps,
      rawPrivate: pRaw,
    },
    bareRepoDir,
    privateHits,
    rawConnections: () => ({ count: rawConnCount, bytes: rawByteCount }),
    resetCounters: () => {
      privateHits.length = 0;
      rawConnCount = 0;
      rawByteCount = 0;
    },
    async close() {
      for (const s of [publicHttp, publicHttps, privateHttp, privateHttps]) {
        s.close();
        s.closeAllConnections?.();
      }
      rawPrivate.close();
      rmSync(bareRepoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** One more server on this PC that Chrome takes for a public site. It has the certificate from `ensureTestCert`. */
export interface Site {
  name: string;
  port: number;
}

/** With these, Chrome finds the sites and trusts them. */
export function chromeArguments(servers?: LocalServers, others: Site[] = []): string[] {
  const names = others.map(({ name, port }) => `MAP ${name}:443 127.0.0.1:${port}`);
  const publicPorts = new Set(others.map(({ port }) => port));
  if (servers) {
    const { publicHttp, publicHttps, privateHttp, privateHttps } = servers.ports;
    names.push(
      `MAP private.test:80 127.0.0.1:${privateHttp}`,
      `MAP private.test:443 127.0.0.1:${privateHttps}`,
      `MAP *.test:80 127.0.0.1:${publicHttp}`,
      `MAP *.test:443 127.0.0.1:${publicHttps}`,
      // Cauldron's name server knows that nobody has a name that ends in .test.
      `MAP *.example:80 127.0.0.1:${publicHttp}`,
    );
    publicPorts.add(publicHttp).add(publicHttps);
  }
  if (!names.length) return [];
  return [
    `--host-resolver-rules=${names.join(', ')}`,
    `--ignore-certificate-errors-spki-list=${ensureTestCert().spki}`,
    `--ip-address-space-overrides=${[...publicPorts].map((port) => `127.0.0.1:${port}=public`).join(',')}`,
  ];
}
