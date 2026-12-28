// Goes to sites with https, through cauldron-bridge or through the browser. Started by core/test/node-worker with the
// ports of its servers: good, expired, wrong.
const https = require('https'), tls = require('tls');
const certs = require('./tls-certificates.cjs');
const [good, expired, wrong] = process.argv.slice(2).map(Number);
const say = (error) => `${error.code} ${String(error.message).slice(0, 160)}`;
const get = (port, options = {}, body) => new Promise((resolve) => {
  const request = https.request({ host: 'site.example.com', port, agent: false, ...options }, (response) => {
    const { authorized } = response.socket; let text = '';
    response.on('data', (data) => { text += data; });
    response.on('end', () => resolve(`${response.statusCode} ${text.trim()} ${authorized}`));
  });
  request.on('error', (error) => resolve(say(error))); request.on('upgrade', (_, socket) => { socket.destroy(); resolve('upgraded'); });
  request.end(body);
});
const log = (name, text) => console.log(`${name}: ${text}`);
(async () => {
  log('good', await get(good, { path: '/a?b=c%20d' }));
  log('body', await get(good, { method: 'POST', headers: { 'content-type': 'text/plain' } }, 'x'.repeat(300_000)));
  try { const answer = await fetch(`https://site.example.com:${good}/fetched`, { method: 'POST', body: 'hello' }); log('fetch', `${answer.status} ${(await answer.text()).trim()}`); } catch (error) { log('fetch', say(error.cause ?? error)); }
  { const agent = new https.Agent({ keepAlive: true, maxSockets: 1 }); log('agent', `${await get(good, { agent })}, ${await get(good, { agent })}`); agent.destroy(); }
  log('expired', await get(expired)); log('wrong name', await get(wrong));
  log('expired, unchecked', await get(expired, { rejectUnauthorized: false }));
  log('own list', await get(good, { ca: certs.other.cert })); log('own list with all', await get(good, { ca: [...tls.rootCertificates, certs.ca.cert] }));
  log('own check', await get(good, { checkServerIdentity: (host, cert) => (cert.fingerprint256 === 'AB' ? undefined : Object.assign(new Error(`not mine, ${Object.keys(cert).length > 0}`), { code: 'MINE' })) }));
  log('own certificate', await get(good, certs.client));
  log('websocket', await get(good, { headers: { connection: 'upgrade', upgrade: 'websocket' } }));
  { const socket = tls.connect({ host: 'site.example.com', port: good, servername: 'site.example.com' }); socket.on('data', (data) => log('  data', data.toString().split('\r\n')[0])); socket.on('error', (error) => log('not http', say(error))); socket.on('secureConnect', () => socket.write('\x01\x02')); await new Promise((resolve) => socket.on('close', resolve)); }
})();
