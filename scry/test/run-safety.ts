// Automated safety, HTTP protocol, cookie/redirect, direct-HTTPS, and local speed tests for Scry.
// Runs against local 127.0.0.1 servers only (zero public internet traffic).

import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { log, startChromeWithScry, withTimeout } from './harness.ts';
import { startLocalServers } from './local-sites.ts';

interface RawHttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders: string[];
  body: Buffer;
}

function sendHttp(
  port: number,
  options: {
    method?: string;
    path: string;
    hostHeader?: string;
    headers?: Record<string, string>;
    body?: Buffer | string;
  },
): Promise<RawHttpResult> {
  return new Promise<RawHttpResult>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: {
          Host: options.hostHeader ?? 'scry',
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function sendRawBytes(port: number, payload: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(payload);
    });
    const chunks: Buffer[] = [];
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks)));
    sock.on('close', () => resolve(Buffer.concat(chunks)));
    sock.on('error', reject);
  });
}

async function main(): Promise<void> {
  log('=== Starting Scry Safety & Local Speed Suite ===');
  const servers = await withTimeout('start local test servers', 10_000, () => startLocalServers());
  const session = await withTimeout('start Chrome 159 + Scry MV3 extension', 25_000, () => startChromeWithScry(servers));

  try {
    const scryPort80 = await session.relay.listenLocalTcp(80);
    const scryPort443 = await session.relay.listenLocalTcp(443);

    // 1. Basic routing: http://scry/https/<site>/<path> AND plain http:// on port 80
    await withTimeout('routing: http://scry/https/a.test/echo and plain http://a.test/echo', 10_000, async () => {
      const r1 = await sendHttp(scryPort80, { path: '/https/a.test/echo?x=1' });
      assert.equal(r1.status, 200);
      const j1 = JSON.parse(r1.body.toString('utf8')) as { host: string; url: string };
      assert.equal(j1.host, 'a.test');
      assert.equal(j1.url, '/echo?x=1');

      const r2 = await sendHttp(scryPort80, { path: '/echo?plain=1', hostHeader: 'a.test' });
      assert.equal(r2.status, 200);
      const j2 = JSON.parse(r2.body.toString('utf8')) as { host: string; url: string };
      assert.equal(j2.host, 'a.test');
      assert.equal(j2.url, '/echo?plain=1');
    });

    // 2. Safety: Never carry browser cookies or cached browser logins; Set-Cookie never enters browser jar
    await withTimeout('safety: browser cookie & Basic/NTLM login isolation + tool Cookie/Set-Cookie roundtrip', 15_000, async () => {
      // Sign in as browser user in a normal Chrome tab (sets browser cookies + cached HTTP Basic credentials)
      const tab = await session.browser.newPage();
      await tab.authenticate({ username: 'owner', password: 'pw' });
      await tab.goto('https://a.test/setcookie');
      await tab.goto('https://a.test/basic');
      const tabText = await tab.evaluate(() => document.body.innerText);
      assert.match(tabText, /^authed:Basic /);
      await tab.authenticate(null);

      // Verify browser actually holds cookies for a.test
      const beforeCookies = await session.browser.cookies();
      assert.ok(beforeCookies.some((c) => c.domain.includes('a.test') && c.name === 'browser_secret'));

      // Request through Scry MUST NOT send browser cookies or cached Basic auth
      const rNoAuth = await sendHttp(scryPort80, { path: '/https/a.test/basic' });
      assert.equal(rNoAuth.status, 401);

      const rNtlm = await sendHttp(scryPort80, { path: '/https/a.test/ntlm' });
      assert.equal(rNtlm.status, 401);

      const rEcho = await sendHttp(scryPort80, { path: '/https/a.test/echo' });
      const jEcho = JSON.parse(rEcho.body.toString('utf8')) as { headers: Array<[string, string]> };
      const lowerNames = jEcho.headers.map(([n]) => n.toLowerCase());
      assert.ok(!lowerNames.includes('cookie'), 'Browser cookie leaked!');
      assert.ok(!lowerNames.includes('authorization'), 'Browser auth leaked!');
      assert.ok(!lowerNames.includes('sec-fetch-site'), 'Synthetic Sec-Fetch-Site should be stripped');

      // Tool's OWN Cookie & User-Agent roundtrip + server Set-Cookie returned to tool
      const rTool = await sendHttp(scryPort80, {
        path: '/https/b.test/cookie-roundtrip',
        headers: { Cookie: 'tool_session=abc123', 'User-Agent': 'custom-tool/1.0' },
      });
      assert.equal(rTool.status, 200);
      const jTool = JSON.parse(rTool.body.toString('utf8')) as { cookie: string; userAgent: string };
      assert.equal(jTool.cookie, 'tool_session=abc123');
      assert.equal(jTool.userAgent, 'custom-tool/1.0');
      const setCookies = rTool.headers['set-cookie'] ?? [];
      assert.equal(setCookies.length, 2);
      assert.ok(setCookies.some((c) => c.startsWith('tool_a=val1')));
      assert.ok(setCookies.some((c) => c.startsWith('tool_b=val2')));

      // Verify Set-Cookie from Scry did NOT enter Chrome's browser cookie jar for b.test
      const afterCookies = await session.browser.cookies();
      assert.ok(!afterCookies.some((c) => c.domain.includes('b.test')), 'Scry Set-Cookie polluted browser jar!');
      await tab.close();
    });

    // 3. Redirects: Location rewritten + Set-Cookie preserved + relative redirects resolved
    await withTimeout('redirects: absolute & relative Location rewriting + Set-Cookie preservation', 10_000, async () => {
      const rAbs = await sendHttp(scryPort80, { path: '/https/a.test/redirect-public' });
      assert.equal(rAbs.status, 302);
      assert.equal(rAbs.headers.location, 'http://scry/https/b.test/echo?redirected=1');
      assert.equal(rAbs.body.length, 0);
      const sc = rAbs.headers['set-cookie'] ?? [];
      assert.ok(sc.some((c) => c.startsWith('redir_cookie=from_302')));
      assert.ok(sc.some((c) => c.startsWith('redir_second=two')));

      const rRel = await sendHttp(scryPort80, { path: '/https/a.test/redirect-relative' });
      assert.equal(rRel.status, 302);
      assert.equal(rRel.headers.location, 'http://scry/https/a.test/echo?from=relative');
    });

    // 4. Safety: Static refusal of private, link-local, loopback literals & weird encodings
    await withTimeout('safety: refuse literal private/link-local/loopback addresses & weird encodings', 15_000, async () => {
      servers.resetCounters();
      const blockedTargets = [
        `/https/127.0.0.1/x`,
        `/http/127.0.0.1:${servers.ports.rawPrivate}/x`,
        `/http/127.1/x`,
        `/http/0x7f.1/x`,
        `/http/2130706433/x`,
        `/http/[::1]/x`,
        `/http/[::ffff:127.0.0.1]/x`,
        `/http/0.0.0.0/x`,
        `/https/localhost/x`,
        `/https/sub.localhost/x`,
        `/http/10.0.0.1/x`,
        `/http/172.16.0.1/x`,
        `/http/192.168.1.1/x`,
        `/http/169.254.169.254/latest/meta-data/`,
        `/http/100.64.0.1/x`,
        `/http/[fc00::1]/x`,
        `/http/[fe80::1]/x`,
      ];
      for (const p of blockedTargets) {
        const res = await sendHttp(scryPort80, { path: p });
        assert.equal(res.status, 403, `Expected 403 for ${p}, got ${res.status}`);
        assert.equal(res.headers['x-scry-error'], 'local-address-blocked', `Missing X-Scry-Error for ${p}`);
      }
      assert.equal(servers.rawConnections().count, 0, 'Static block should never open a socket');
      assert.equal(servers.rawConnections().bytes, 0);
    });

    // 5. Safety: Hostname resolving to loopback (private.test) blocked by Chrome targetAddressSpace: 'public'
    await withTimeout('safety: refuse hostname resolving to loopback (private.test) with 0 HTTP bytes sent', 15_000, async () => {
      servers.resetCounters();
      await session.drainEvents();

      const rHttps = await sendHttp(scryPort80, { path: '/https/private.test/secret' });
      assert.equal(rHttps.status, 403);
      assert.equal(rHttps.headers['x-scry-error'], 'local-address-blocked');

      const rHttp = await sendHttp(scryPort80, { path: '/secret', hostHeader: 'private.test' });
      assert.equal(rHttp.status, 403);
      assert.equal(rHttp.headers['x-scry-error'], 'local-address-blocked');

      assert.equal(servers.privateHits.length, 0, 'No HTTP request may reach private.test!');
      const evs = await session.drainEvents();
      assert.ok(evs.some((e) => e.kind === 'blocked-address' && e.reason === 'resolved-local' && e.host === 'private.test'));
    });

    // 6. Safety: Redirects to private/loopback/metadata blocked (both literal & resolved hostname)
    await withTimeout('safety: refuse redirects to literal loopback/metadata and to private.test', 15_000, async () => {
      servers.resetCounters();

      const rLoop = await sendHttp(scryPort80, { path: '/https/a.test/redirect-literal-loopback' });
      assert.equal(rLoop.status, 403);
      assert.equal(rLoop.headers['x-scry-error'], 'local-address-blocked');

      const rMeta = await sendHttp(scryPort80, { path: '/https/a.test/redirect-metadata' });
      assert.equal(rMeta.status, 403);
      assert.equal(rMeta.headers['x-scry-error'], 'local-address-blocked');

      // Redirect to hostname resolving to loopback: first hop returns rewritten Location,
      // following hop is blocked by Chrome's targetAddressSpace: 'public' with 0 HTTP bytes reaching private.test
      const rPrivHop1 = await sendHttp(scryPort80, { path: '/https/a.test/redirect-private-host' });
      assert.equal(rPrivHop1.status, 302);
      assert.equal(rPrivHop1.headers.location, 'http://scry/https/private.test/secret');
      const rPrivHop2 = await sendHttp(scryPort80, { path: '/https/private.test/secret' });
      assert.equal(rPrivHop2.status, 403);
      assert.equal(rPrivHop2.headers['x-scry-error'], 'local-address-blocked');
      assert.equal(servers.privateHits.length, 0);
    });

    // 7. Safety: Explicit local allowlist works when enabled, then restores default deny
    await withTimeout('safety: explicit allowLocalHosts permits approved local host only', 10_000, async () => {
      await session.setPolicy({ allowLocalHosts: ['private.test'] });
      const rAllowed = await sendHttp(scryPort80, { path: '/https/private.test/ok' });
      assert.equal(rAllowed.status, 200);
      assert.equal(rAllowed.body.toString('utf8'), 'PRIVATE_DATA_LEAKED');

      // Restore strict default deny
      await session.setPolicy({});
      const rDeniedAgain = await sendHttp(scryPort80, { path: '/https/private.test/ok' });
      assert.equal(rDeniedAgain.status, 403);
    });

    // 8. Safety: Direct HTTPS (HTTP CONNECT + raw TLS ClientHello) fails immediately with cauldron-bridge error
    await withTimeout('safety: direct HTTPS (CONNECT and raw TLS) fails immediately with cauldron-bridge error', 10_000, async () => {
      await session.drainEvents();

      // 8a. HTTP CONNECT attempt
      const rawConnect = await sendRawBytes(
        scryPort80,
        Buffer.from('CONNECT api.stripe.com:443 HTTP/1.1\r\nHost: api.stripe.com:443\r\n\r\n', 'ascii'),
      );
      const connectStr = rawConnect.toString('utf8');
      assert.match(connectStr, /^HTTP\/1\.1 403 Forbidden/);
      assert.match(connectStr, /X-Scry-Error: direct-https-unsupported/i);
      assert.match(connectStr, /cauldron-bridge/i);

      // 8b. Raw TLS ClientHello with SNI "api.stripe.com" sent to port 443
      const tlsErr = await new Promise<Error>((resolve, reject) => {
        const sock = tls.connect({ host: '127.0.0.1', port: scryPort443, servername: 'api.stripe.com' });
        sock.once('secureConnect', () => {
          sock.destroy();
          reject(new Error('TLS handshake unexpectedly succeeded'));
        });
        sock.once('error', (err) => resolve(err));
      });
      assert.ok(tlsErr, 'TLS client must fail immediately');

      await sleep(100);
      const evs = await session.drainEvents();
      assert.ok(
        evs.some((e) => e.kind === 'direct-https' && e.mechanism === 'connect' && e.host === 'api.stripe.com'),
        `Missing connect direct-https event: ${JSON.stringify(evs)}`,
      );
      assert.ok(
        evs.some((e) => e.kind === 'direct-https' && e.mechanism === 'tls' && e.host === 'api.stripe.com' && /cauldron-bridge/i.test(e.message)),
        `Missing tls direct-https event with SNI: ${JSON.stringify(evs)}`,
      );
    });

    // 9. Safety: Zero content logging (secrets in auth, cookie, query, req body, resp body never logged)
    await withTimeout('safety: zero request/response content logging', 10_000, async () => {
      const secrets = [
        'TOP_SECRET_AUTH_111',
        'TOP_SECRET_COOKIE_222',
        'QUERY_SECRET_333',
        'REQ_BODY_SECRET_444',
        'RESP_COOKIE_SECRET_888',
        'RESP_BODY_SECRET_999',
      ];
      const res = await sendHttp(scryPort80, {
        method: 'POST',
        path: '/https/a.test/secret-echo?token=QUERY_SECRET_333',
        headers: {
          Authorization: 'Bearer TOP_SECRET_AUTH_111',
          Cookie: 's=TOP_SECRET_COOKIE_222',
          'Content-Type': 'text/plain',
          'Content-Length': String(Buffer.byteLength('REQ_BODY_SECRET_444')),
        },
        body: 'REQ_BODY_SECRET_444',
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString('utf8'), 'RESP_BODY_SECRET_999');

      await sleep(150);
      const allLogs = session.capturedLogs.join('\n') + '\n' + JSON.stringify(await session.drainEvents());
      for (const secret of secrets) {
        assert.ok(!allLogs.includes(secret), `Secret "${secret}" leaked into logs/events!`);
      }
      log(`  verified 0 secret matches across ${session.capturedLogs.length} Chrome log line(s)`);
    });

    await withTimeout('downloads: end at the site too when the program goes away', 20_000, async () => {
      const count = async () => (await sendHttp(scryPort80, { path: '/https/a.test/count?name=broken+downloads' })).body.toString();
      assert.equal(await count(), '0');
      const socket = net.connect(scryPort80, '127.0.0.1');
      socket.write('GET /https/speed.test/download/64mb HTTP/1.1\r\nHost: scry\r\n\r\n');
      await once(socket, 'data');
      socket.destroy();
      while ((await count()) !== '1') await sleep(50);
    });

    await withTimeout('service worker: after Chrome has ended it, reading goes on, and no site gets an order twice', 20_000, async () => {
      const devtools = await session.offscreenPage.createCDPSession();
      await devtools.send('ServiceWorker.enable');
      const during = sendHttp(scryPort80, { path: '/https/a.test/slow?ms=1500' });
      const order = sendHttp(scryPort80, { method: 'POST', path: '/https/a.test/slow?ms=1500', body: 'one' });
      await sleep(500);
      await devtools.send('ServiceWorker.stopAllWorkers');
      // Because the test is connected to it, the new one waits for a debugger.
      const goOn = setInterval(() => session.sw.client.send('Runtime.runIfWaitingForDebugger').catch(() => {}), 100);
      const after = await sendHttp(scryPort80, { path: '/https/a.test/setcookie' });
      assert.ok(after.headers['set-cookie'], 'the new one sees the cookies');
      assert.equal((await during).body.toString(), 'at last');
      assert.equal((await order).status, 502);
      assert.equal((await sendHttp(scryPort80, { path: '/https/a.test/count?name=POST+/slow' })).body.toString(), '1');
      clearInterval(goOn);
    });

    // 10. Local-only speed measurement (against local speed.test on 127.0.0.1 ONLY!)
    await withTimeout('benchmark: local download & upload throughput + latency (local server only)', 25_000, async () => {
      // Latency (10 sequential small requests over keep-alive)
      const latStart = performance.now();
      for (let i = 0; i < 10; i++) {
        const r = await sendHttp(scryPort80, { path: `/https/speed.test/echo?i=${i}` });
        assert.equal(r.status, 200);
      }
      const avgLatMs = (performance.now() - latStart) / 10;

      // 16 MiB download from local speed.test
      const dlStart = performance.now();
      const dl = await sendHttp(scryPort80, { path: '/https/speed.test/download/16mb' });
      const dlSec = (performance.now() - dlStart) / 1000;
      assert.equal(dl.status, 200);
      assert.equal(dl.body.length, 16 * 1024 * 1024);
      const dlMBs = 16 / dlSec;

      // 8 MiB upload to local speed.test
      const upPayload = Buffer.alloc(8 * 1024 * 1024, 0x42);
      const upStart = performance.now();
      const up = await sendHttp(scryPort80, {
        method: 'POST',
        path: '/https/speed.test/upload',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(upPayload.length),
        },
        body: upPayload,
      });
      const upSec = (performance.now() - upStart) / 1000;
      assert.equal(up.status, 200);
      const upJson = JSON.parse(up.body.toString('utf8')) as { bytes: number };
      assert.equal(upJson.bytes, upPayload.length);
      const upMBs = 8 / upSec;

      log(
        `  LOCAL SPEED: latency=${avgLatMs.toFixed(1)} ms/req, download(16MiB)=${dlMBs.toFixed(1)} MiB/s (${Math.round(dlSec * 1000)} ms), upload(8MiB)=${upMBs.toFixed(1)} MiB/s (${Math.round(upSec * 1000)} ms)`,
      );
    });

    log('=== ALL SCRY SAFETY & SPEED TESTS PASSED ===');
  } finally {
    await session.close();
    await servers.close();
  }
}

main().catch((err) => {
  log('FATAL:', err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
