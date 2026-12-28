// A server and its clients in one process. Prints the same with every Node 24.
const http = require('http'), net = require('net'), { createHash } = require('crypto'), { once } = require('events');
const md5 = (data) => createHash('md5').update(data).digest('hex').slice(0, 12);
const read = async (stream) => { const parts = []; for await (const part of stream) parts.push(part); return Buffer.concat(parts); };
const lines = []; const log = (...args) => console.log(...args);
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/echo') { let body; try { body = await read(req); } catch (error) { return log('request ended', error.code, error.message); } res.writeHead(200, { 'x-size': body.length, 'content-type': 'application/octet-stream' }); return res.end(body); }
  if (url.pathname === '/order') { const seen = []; req.on('data', (part) => { seen.push('data'); process.nextTick(() => seen.push('tick')); Promise.resolve().then(() => seen.push('promise')); }); req.on('end', () => { seen.push('end'); res.end(seen.join(' ')); }); return; }
  if (url.pathname === '/chunks') { res.setHeader('Trailer', 'x-sum'); for (let i = 0; i < 5; i++) { res.write(`part ${i};`); await new Promise((r) => setTimeout(r, 3)); } res.addTrailers({ 'x-sum': 'five' }); return res.end(); }
  if (url.pathname === '/headers') return res.end(JSON.stringify([req.method, req.httpVersion, req.headers, req.rawHeaders.length]));
  if (url.pathname === '/none') { res.statusCode = 204; return res.end(); }
  if (url.pathname === '/not-modified') { res.writeHead(304, 'Same As Before'); return res.end(); }
  if (url.pathname === '/big') { const part = Buffer.alloc(100_000, 'x'); for (let i = 0; i < 30; i++) if (!res.write(part)) await once(res, 'drain'); return res.end(); }
  res.statusCode = 404; res.end('nothing here\n');
});
server.on('checkContinue', (req, res) => { log('checkContinue', req.headers.expect); res.writeContinue(); server.emit('request', req, res); });
server.on('upgrade', (req, socket, head) => { log('upgrade', req.headers.upgrade, head.toString()); socket.write('HTTP/1.1 101 Switching\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nhello '); socket.on('data', (data) => socket.end(`<${data}>`)); });
server.on('clientError', (error, socket) => { log('clientError', error.code, error.bytesParsed, error.message, error.reason); if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
const ask = (options, body) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: server.address().port, ...options }, async (res) => { try { const data = await read(res); resolve({ status: res.statusCode, text: res.statusMessage, headers: res.headers, trailers: res.trailers, data }); } catch (error) { reject(error); } });
  req.on('error', reject); req.on('continue', () => log('continue')); req.on('information', (info) => log('information', info.statusCode));
  if (Array.isArray(body)) { for (const part of body) req.write(part); req.end(); } else req.end(body);
});
const raw = (text, cut) => new Promise((resolve) => {
  const socket = net.connect(server.address().port, '127.0.0.1'); let all = '';
  socket.on('data', (data) => { all += data; }); socket.on('close', () => resolve(all.replace(/Date: .*\r\n/g, '')));
  if (!cut) socket.end(text); else (async () => { for (let at = 0; at < text.length; at += cut) { socket.write(text.slice(at, at + cut)); await new Promise((r) => setTimeout(r, 2)); } socket.end(); })();
});
(async () => {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const show = ({ status, text, headers, trailers, data }) => { delete headers.date; return [status, text, JSON.stringify(headers), JSON.stringify(trailers), data.length > 100 ? `${data.length} ${md5(data)}` : JSON.stringify(data.toString())].join(' '); };
  log('404', show(await ask({ path: '/x' })));
  for (const size of [0, 1, 1000, 65_536, 300_000]) { const body = Buffer.alloc(size, 'abcdefg'); const answer = await ask({ path: '/echo', method: 'POST' }, body); log('echo', size, answer.data.equals(body), answer.headers['x-size'], answer.headers['content-length']); }
  log('chunked', show(await ask({ path: '/echo', method: 'PUT' }, ['one ', 'two ', Buffer.from('three')])));
  log('order', show(await ask({ path: '/order', method: 'POST', headers: { 'content-length': 5 } }, 'hello')));
  log('order', show(await ask({ path: '/order', method: 'POST' }, ['a', 'b', 'c'])));
  log('chunks', show(await ask({ path: '/chunks' })));
  log('headers', show(await ask({ path: '/headers', headers: { 'X-One': 'a', 'x-two': ['b', 'c'], Cookie: ['d=1', 'e=2'], 'X-Umlaut': 'fünf', Host: 'example.test' } })));
  const many = Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`x-h${i}`, `v${i}`])); const answer = JSON.parse((await ask({ path: '/headers', headers: { ...many, host: 'h' } })).data); log('many', Object.keys(answer[2]).length, answer[2]['x-h89'], answer[3]);
  log('none', show(await ask({ path: '/none' }))); log('304', show(await ask({ path: '/not-modified' }))); log('HEAD', show(await ask({ path: '/x', method: 'HEAD' }))); log('big', show(await ask({ path: '/big' })));
  log('expect', show(await ask({ path: '/echo', method: 'POST', headers: { expect: '100-continue', 'content-length': 2 } }, 'ok')));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 2 }); const ports = new Set(); server.on('connection', (socket) => ports.add(socket.remotePort));
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => ask({ path: '/echo', method: 'POST', agent }, `number ${i}`))); log('agent', all.map(({ data }) => data.toString()).join(','), 'connections:', ports.size); agent.destroy();
  log('raw', JSON.stringify(await raw('GET /x HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n')));
  log('pieces', JSON.stringify(await raw('POST /echo HTTP/1.1\r\nHost: abc\r\nX-Long:  value with spaces   \r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello world', 3)));
  log('pipelined', JSON.stringify(await raw('GET /a HTTP/1.1\r\nHost: a\r\n\r\nPOST /echo HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n4;ext=1\r\ndefg\r\n0\r\nX-After: yes\r\n\r\nGET /none HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n')));
  for (const text of ['garbage\r\n\r\n', 'GET / HTTP/1.1\r\n\r\n', 'GET / HTTP/1.1\r\nHost: a\r\nBad Header: x\r\n\r\n', 'GET / HTTP/9.9\r\nHost: a\r\n\r\n', `GET / HTTP/1.1\r\nHost: a\r\nX: ${'y'.repeat(20_000)}\r\n\r\n`, 'POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n', 'POST /echo HTTP/1.1\r\nHost: a\r\nContent-Length: 50\r\n\r\nshort']) log('broken', JSON.stringify(await raw(text)));
  const socket = net.connect(server.address().port, '127.0.0.1'); socket.write('GET / HTTP/1.1\r\nHost: a\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\nfirst'); let got = ''; socket.on('data', (data) => { got += data; if (got.endsWith('hello ')) socket.write('later'); }); await once(socket, 'close'); log('upgraded', JSON.stringify(got));
  await ask({ path: '/x', port: 1 }).catch((error) => log('refused', error.code, error.syscall, error.address, error.port));
  const early = http.get({ host: '127.0.0.1', port: server.address().port, path: '/big' }, (res) => res.once('data', () => res.destroy())); await once(early, 'close'); log('destroyed', early.destroyed);
  const controller = new AbortController(); const aborted = http.get({ host: '127.0.0.1', port: server.address().port, path: '/chunks', signal: controller.signal }); aborted.on('error', (error) => log('aborted', error.name, error.code)); controller.abort(); await new Promise((resolve) => aborted.on('close', resolve));
  server.close(() => log('closed')); server.closeIdleConnections();
})();
