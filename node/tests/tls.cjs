// TLS: servers and clients in one process, and above all the connections that must not come about. Prints the same with
// every Node 24.
const tls = require('tls'), https = require('https'), net = require('net'), http = require('http'), { createHash, X509Certificate } = require('crypto');
const { Duplex } = require('stream'), { once } = require('events');
const certs = require('./tls-certificates.cjs');
const md5 = (data) => createHash('md5').update(data).digest('hex').slice(0, 12);
const log = (...args) => console.log(...args);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The one that Node has begins with the number of the process.
process.removeAllListeners('warning');
process.on('warning', (warning) => log('warning', warning.name, warning.message));
const ca = certs.ca.cert;
/** What an error says about itself. Lines of OpenSSL's source and numbers of threads are not part of it. */
const say = (error) => error && [error.name, error.code, error.library, error.reason, String(error.message).replace(/[0-9A-F]{8,16}:error:/, 'error:').replace(/\.c:\d+:/, '.c:'), error.opensslErrorStack?.length].filter((part) => part !== undefined).join(' | ').trim();
const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
/** One connection to a server that says hello. */
async function meet(serverOptions, clientOptions, use) {
  const seen = [];
  const server = tls.createServer({ ...certs.good, ...serverOptions }, (socket) => { seen.push(['server', socket.authorized, say(socket.authorizationError) ?? socket.authorizationError]); socket.on('error', () => {}); socket.end('hello'); });
  server.on('tlsClientError', (error) => seen.push(['tlsClientError', say(error)]));
  const port = await listen(server);
  const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca, ...clientOptions });
  let text = ''; socket.on('data', (data) => { text += data; });
  const outcome = await new Promise((resolve) => { let state = 'closed'; socket.on('secureConnect', () => { state = `secure ${socket.authorized} ${socket.authorizationError}`; use?.(socket, server); }); socket.on('error', (error) => { state = say(error); }); socket.on('close', () => resolve(state)); });
  server.close(); await once(server, 'close');
  return [outcome, text, ...(seen.length ? [JSON.stringify(seen)] : [])].join(' ; ');
}
const get = (options) => new Promise((resolve) => { const request = https.get(options, (response) => { const { authorized } = response.socket; let text = ''; response.on('data', (data) => { text += data; }); response.on('end', () => resolve(`${response.statusCode} ${text} ${authorized}`)); }); request.on('error', (error) => resolve(say(error))); });

(async () => {
  // Attacks, and what looks like one.
  for (const name of ['good', 'rsa', 'chained', 'wrong', 'nameless', 'expired', 'future', 'unknown', 'revoked', 'quoted', 'self', 'client']) log(name, await meet({ ...certs[name] }, {}));
  log('chained, complete', await meet({ key: certs.chained.key, cert: certs.chained.cert + certs.middle.cert }, {}));
  log('revoked, with list', await meet({ ...certs.revoked }, { crl: certs.crl }));
  log('good, with list', await meet({ ...certs.good }, { crl: certs.crl }));
  log('another name', await meet({}, { servername: 'evil.test' }));
  log('name with a star', await meet({}, { servername: 'a.example.com' }), await meet({}, { servername: 'a.b.example.com' }));
  log('address', await meet({}, { servername: undefined }), await meet({ ...certs.wrong }, { servername: undefined }));
  log('trusted by default', await meet({}, { ca: undefined }));
  log('trusted nobody', await meet({}, { ca: [] }));
  log('trusted leaf only', await meet({ ...certs.unknown }, { ca: certs.unknown.cert }), await meet({ ...certs.unknown }, { ca: certs.unknown.cert, allowPartialTrustChain: true }));
  log('own check', await meet({ ...certs.wrong }, { checkServerIdentity: (host, cert) => { log('  asked for', host, cert.subject.CN, cert.subjectaltname); } }));
  log('own refusal', await meet({}, { checkServerIdentity: () => new Error('not this one') }));
  for (const name of ['wrong', 'expired', 'unknown']) log('unchecked', name, await meet({ ...certs[name] }, { rejectUnauthorized: false }));
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1'; log('variable is 1', await meet({ ...certs.expired }, {}));
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'; log('variable is 0', await meet({ ...certs.expired }, {})); log('variable is 0, option is true', await meet({ ...certs.expired }, { rejectUnauthorized: true }));
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; log('no variable', await meet({ ...certs.expired }, {}));

  // Versions and ciphers.
  const facts = (socket) => log('  ', socket.getProtocol(), JSON.stringify(socket.getCipher()), JSON.stringify(socket.getEphemeralKeyInfo()), socket.alpnProtocol, socket.isSessionReused(), socket.getSharedSigalgs().length, socket.getFinished().length, socket.getPeerFinished().length);
  for (const options of [{}, { maxVersion: 'TLSv1.2' }, { ciphers: 'TLS_CHACHA20_POLY1305_SHA256' }, { ciphers: 'TLS_AES_128_GCM_SHA256', ecdhCurve: 'P-256' }, { maxVersion: 'TLSv1.2', ciphers: 'ECDHE-RSA-AES256-SHA' }, { maxVersion: 'TLSv1.2', ciphers: 'AES128-GCM-SHA256' }, { ecdhCurve: 'P-384:X25519' }]) log('version', JSON.stringify(options), await meet({ ...certs.rsa }, options, facts));
  log('old', await meet({ maxVersion: 'TLSv1.1' }, {})); log('nothing in common', await meet({ minVersion: 'TLSv1.3' }, { maxVersion: 'TLSv1.2' })); log('no cipher', await meet({ ciphers: 'TLS_AES_256_GCM_SHA384' }, { ciphers: 'TLS_CHACHA20_POLY1305_SHA256' }));
  log('protocols', await meet({ ALPNProtocols: ['a', 'h2', 'http/1.1'] }, { ALPNProtocols: ['http/1.1', 'h2'] }, facts)); log('no protocol', await meet({ ALPNProtocols: ['a'] }, { ALPNProtocols: ['b'] }));
  log('chosen protocol', await meet({ ALPNCallback: ({ servername, protocols }) => { log('  ', servername, protocols); return protocols[1]; } }, { ALPNProtocols: ['x', 'y'] }, facts));
  log('names', await meet({ SNICallback: (name, done) => { log('  SNI', name); setTimeout(() => done(null, tls.createSecureContext(certs.rsa)), 2); } }, {}, (socket) => log('  ', socket.getPeerCertificate().subject.CN)));
  log('wrong SNI', await meet({ SNICallback: (name, done) => done(new Error('unknown name')) }, {}));

  // Who the client is.
  for (const version of ['TLSv1.2', 'TLSv1.3']) {
    const asks = { requestCert: true, ca, maxVersion: version };
    log('client', version, await meet(asks, { ...certs.client }), await meet(asks, {}));
    log('stranger', version, await meet(asks, { ...certs.unknown }), await meet({ ...asks, rejectUnauthorized: false }, { ...certs.unknown }));
  }
  log('locked key', await meet({ requestCert: true, ca }, { cert: certs.client.cert, key: certs.locked, passphrase: 'secret' })); log('bundle', await meet({ requestCert: true, ca }, { pfx: certs.pfx, passphrase: 'secret' }));

  // Settings that cannot work.
  for (const [name, options] of Object.entries({ password: { key: certs.locked, passphrase: 'wrong' }, 'no password': { key: certs.locked }, 'other key': { key: certs.rsa.key, cert: certs.good.cert }, 'no key': { key: 'nothing' }, 'no cert': { cert: 'nothing' }, 'broken cert': { cert: certs.good.cert.replace(/M/g, 'N') }, ciphers: { ciphers: 'no-such-cipher' }, curve: { ecdhCurve: 'no-such-curve' }, sigalgs: { sigalgs: 'none' }, pfx: { pfx: certs.pfx, passphrase: 'wrong' }, 'broken pfx': { pfx: Buffer.from('x') }, crl: { crl: 'nothing' }, method: { secureProtocol: 'SSLv3_method' }, 'unknown method': { secureProtocol: 'x' }, dhparam: { dhparam: 'x' }, version: { minVersion: 'x' } })) { try { tls.createSecureContext(options); log('setting', name, 'is fine'); } catch (error) { log('setting', name, say(error)); } }

  // Certificates as objects.
  const plain = (value) => JSON.stringify(value, (key, item) => (item?.type === 'Buffer' ? md5(Buffer.from(item.data)) : item));
  await meet({ key: certs.chained.key, cert: certs.chained.cert + certs.middle.cert }, {}, (socket) => {
    const all = []; for (let cert = socket.getPeerCertificate(true); cert; cert = cert.issuerCertificate === cert ? undefined : cert.issuerCertificate) all.push(plain({ ...cert, issuerCertificate: undefined }));
    log('chain', all.join('\n  ')); log('own', plain(socket.getCertificate())); const x509 = socket.getPeerX509Certificate(); log('x509', x509.subject, x509.issuerCertificate?.subject, x509.issuerCertificate?.issuerCertificate?.subject); log('session', socket.getSession().length > 100, socket.getTLSTicket()?.length); log('material', socket.exportKeyingMaterial(20, 'label', Buffer.from('context')).length);
  });
  for (const name of ['good', 'rsa', 'quoted', 'ca']) { const cert = new X509Certificate(certs[name].cert); log(name, plain([cert.subject, cert.issuer, cert.subjectAltName, cert.infoAccess, cert.validFrom, cert.validTo, cert.validToDate, cert.fingerprint, cert.fingerprint256, cert.keyUsage, cert.serialNumber, cert.signatureAlgorithm, cert.signatureAlgorithmOid, cert.ca, cert.raw, cert.checkHost('localhost'), cert.checkHost('x.example.com'), cert.checkHost('x.example.com', { wildcards: false }), cert.checkIP('127.0.0.1'), cert.checkIP('::1'), cert.checkEmail('a@example.test'), cert.checkIssued(new X509Certificate(ca))]), cert.toString() === certs[name].cert); log(plain(cert.toLegacyObject())); }
  try { new X509Certificate('nothing'); } catch (error) { log('no certificate', say(error)); }

  // Sessions.
  for (const maxVersion of ['TLSv1.2', 'TLSv1.3']) {
    const server = tls.createServer({ ...certs.good, maxVersion }, (socket) => { socket.on('error', () => {}); socket.write('x'); socket.on('data', () => socket.end()); }); const port = await listen(server); let session; const kinds = [];
    for (let round = 0; round < 3; round++) { const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca, session }); socket.on('session', (next) => { session = next; }); await once(socket, 'data'); kinds.push(socket.isSessionReused()); socket.write('y'); socket.resume(); await once(socket, 'close'); }
    log('sessions', maxVersion, kinds.join(' ')); server.close();
  }
  { const store = new Map(), kinds = []; const server = tls.createServer({ ...certs.good, maxVersion: 'TLSv1.2', secureOptions: require('constants').SSL_OP_NO_TICKET }, (socket) => socket.end('x')); server.on('newSession', (id, data, done) => { store.set(id.toString('hex'), data); setTimeout(done, 2); }); server.on('resumeSession', (id, done) => { kinds.push('asked'); setTimeout(() => done(null, store.get(id.toString('hex')) ?? null), 2); }); const port = await listen(server); let session; for (let round = 0; round < 2; round++) { const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca, session }); await once(socket, 'secureConnect'); session = socket.getSession(); kinds.push(socket.isSessionReused()); socket.resume(); await once(socket, 'close'); } log('own sessions', store.size, kinds.join(' ')); server.close(); }
  { const lines = []; await meet({}, {}, (socket, server) => {}); const server = tls.createServer(certs.good, (socket) => socket.end('x')); server.on('keylog', (line) => lines.push(line.toString().split(' ')[0])); const port = await listen(server); const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca }); await once(socket.resume(), 'close'); log('keylog', lines.join(' ')); server.close(); }
  log('status', await meet({}, { requestOCSP: true }, (socket) => socket.on('OCSPResponse', (answer) => log('  answer', answer))));
  const psk = Buffer.from('0123456789abcdef'); for (const version of ['TLSv1.2', 'TLSv1.3']) log('shared key', version, await meet({ cert: undefined, key: undefined, ciphers: 'PSK+AES128:TLS_AES_128_GCM_SHA256', maxVersion: version, pskIdentityHint: 'hint', pskCallback: (socket, identity) => { log('  server', identity); return psk; } }, { ca: undefined, ciphers: 'PSK+AES128:TLS_AES_128_GCM_SHA256', checkServerIdentity: () => {}, pskCallback: (hint) => { log('  client', hint); return { psk, identity: 'me' }; } }));

  // Much data, both ways, and other streams below.
  const big = Buffer.from(Array.from({ length: 700_000 }, (_, index) => index * 7));
  const echo = tls.createServer(certs.good, (socket) => { socket.on('error', () => {}); socket.pipe(socket); }); const port = await listen(echo);
  const send = async (options) => { const socket = tls.connect({ servername: 'localhost', ca, ...options }); const parts = []; socket.on('data', (data) => parts.push(data)); for (let at = 0; at < big.length; at += 77_777) if (!socket.write(big.subarray(at, at + 77_777))) await once(socket, 'drain'); socket.end(); await once(socket, 'close'); return `${Buffer.concat(parts).length} ${md5(Buffer.concat(parts)) === md5(big)} ${socket.bytesRead} ${socket.bytesWritten}`; };
  log('echo', await send({ port, host: '127.0.0.1' })); log('several', (await Promise.all([1, 2, 3].map(() => send({ port, host: '127.0.0.1' })))).join(', '));
  { const below = net.connect(port, '127.0.0.1'); log('on a socket', await send({ socket: below })); }
  { const below = net.connect(port, '127.0.0.1'); const stream = new Duplex({ read() { below.resume(); }, write(data, _, done) { below.write(data, done); }, final(done) { below.end(done); } }); below.on('data', (data) => { if (!stream.push(data)) below.pause(); }); below.on('end', () => stream.push(null)); log('on a stream', await send({ socket: stream })); }
  { const outer = tls.createServer({ ...certs.rsa, allowHalfOpen: true }, (socket) => { const inner = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true }); socket.pipe(inner).pipe(socket); socket.on('error', () => {}); }); const outerPort = await listen(outer); const below = tls.connect({ port: outerPort, host: '127.0.0.1', servername: 'localhost', ca }); log('TLS in TLS', await send({ socket: below })); outer.close(); }
  { const own = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca, onread: { buffer: Buffer.alloc(1000), callback(count, buffer) { got += count; if (got === 5000) own.end(); return true; } } }); let got = 0; own.write(big.subarray(0, 5000)); await once(own, 'close'); log('own memory', got); }
  echo.close();

  // Not what the other side expects.
  { const server = tls.createServer(certs.good); server.on('tlsClientError', (error) => log('  tlsClientError', say(error))); const port = await listen(server); const plain = net.connect(port, '127.0.0.1'); plain.on('error', () => {}); plain.end('GET / HTTP/1.1\r\n\r\n'); plain.resume(); await once(plain, 'close'); const cut = net.connect(port, '127.0.0.1'); cut.on('error', () => {}); cut.end(Buffer.from('160301', 'hex')); cut.resume(); await once(cut, 'close'); await wait(5); log('plain to TLS'); server.close(); }
  { const server = net.createServer((socket) => { socket.on('error', () => {}); socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); }); const port = await listen(server); log('TLS to plain', await get({ port, host: '127.0.0.1', ca })); server.close(); }
  { const server = net.createServer((socket) => { socket.on('error', () => {}); socket.once('data', () => socket.end()); }); const port = await listen(server); log('gone', await get({ port, host: '127.0.0.1', ca })); server.close(); }
  { let bytes = 0; const server = await new Promise((resolve) => { const inner = tls.createServer(certs.good, (socket) => { socket.on('error', () => {}); socket.write('secret'.repeat(100)); }); inner.listen(0, '127.0.0.1', () => resolve(inner)); }); const between = net.createServer((socket) => { const out = net.connect(server.address().port, '127.0.0.1'); socket.on('error', () => {}); out.on('error', () => {}); socket.pipe(out); out.on('data', (data) => { bytes += data.length; if (data.length > 600 && data.includes(0x17) && bytes > 1400) data[data.length - 1] ^= 1; socket.write(data); }); out.on('close', () => socket.destroy()); }); const port = await listen(between); const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca }); let text = ''; socket.on('data', (data) => { text += data; }); const error = await new Promise((resolve) => { socket.on('error', resolve); socket.on('close', () => resolve()); }); log('changed on the way', text.length < 600, Boolean(error)); server.close(); between.close(); }

  // https, and fetch.
  const server = https.createServer(certs.good, (request, response) => { let size = 0; request.on('data', (data) => { size += data.length; }); request.on('end', () => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify([request.method, request.url, request.socket.encrypted, size])); }); }); const secure = await listen(server);
  log('https', await get({ port: secure, host: 'localhost', family: 4, path: '/a?b', ca })); log('https unknown', await get({ port: secure, host: 'localhost', family: 4 })); log('https wrong name', await get({ port: secure, host: '127.0.0.1', servername: 'evil.test', ca }));
  { const agent = new https.Agent({ keepAlive: true, maxSockets: 2, ca }); log('agent', (await Promise.all(Array.from({ length: 6 }, (_, index) => get({ port: secure, host: 'localhost', family: 4, agent, path: `/${index}` })))).join(' ')); agent.destroy(); }
  { const proxy = http.createServer(); proxy.on('connect', (request, socket, head) => { const out = net.connect(secure, '127.0.0.1', () => { socket.write('HTTP/1.1 200 OK\r\n\r\n'); out.write(head); socket.pipe(out).pipe(socket); }); socket.on('error', () => {}); }); const port = await listen(proxy); const request = http.request({ port, host: '127.0.0.1', method: 'CONNECT', path: 'localhost:443' }); request.end(); const [, socket] = await once(request, 'connect'); log('through a proxy', await get({ createConnection: () => tls.connect({ socket, servername: 'localhost', ca }), path: '/proxy', host: 'localhost' })); proxy.close(); }
  const fetched = async (url, options) => { try { const answer = await fetch(url, options); return `${answer.status} ${await answer.text()}`; } catch (error) { return `${error.message}: ${say(error.cause)}`; } };
  log('fetch unknown', await fetched(`https://localhost:${secure}/`));
  log('default list', tls.getCACertificates('default').length === tls.rootCertificates.length, tls.getCACertificates('extra').length, tls.getCiphers().length); const before = tls.getCACertificates('default'); tls.setDefaultCACertificates([ca]); log('list', tls.getCACertificates('default').length);
  log('fetch', await fetched(`https://localhost:${secure}/f`), await fetched(`https://localhost:${secure}/g`, { method: 'POST', body: big })); { const bad = https.createServer(certs.wrong, (request, response) => response.end('never')); const port = await listen(bad); log('fetch wrong name', await fetched(`https://localhost:${port}/`)); bad.close(); }
  try { tls.setDefaultCACertificates(['nothing']); } catch (error) { log('no list', say(error)); } tls.setDefaultCACertificates(before); log('https unknown again', await get({ port: secure, host: 'localhost', family: 4 }));
  server.close(); server.closeAllConnections(); log('end');
  // Nothing keeps the process now, also not the time that a server gives its clients for a handshake.
})();
