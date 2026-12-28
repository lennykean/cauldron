// Cryptography, also in the thread pool, and TLS over the loopback device.
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const http2 = require('node:http2');
const tls = require('node:tls');
const { once } = require('node:events');
const { promisify } = require('node:util');

async function main() {
  console.log(crypto.createHash('sha256').update('text').digest('hex'));
  console.log(crypto.createHmac('sha512', 'key').update('text').digest('base64').slice(0, 20), crypto.randomBytes(16).length);
  console.log(/^[0-9a-f]{8}-/.test(crypto.randomUUID()), crypto.randomInt(5, 6), crypto.timingSafeEqual(Buffer.from('a'), Buffer.from('a')));
  const keys = await Promise.all(Array.from({ length: 8 }, (_, i) => promisify(crypto.pbkdf2)('password', `salt ${i}`, 10_000, 8, 'sha256')));
  console.log(keys.map((key) => key.toString('hex')).join(' '));
  console.log((await promisify(crypto.scrypt)('password', 'salt', 16)).toString('hex'));

  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.alloc(32, 1), Buffer.alloc(12, 2));
  const encrypted = Buffer.concat([cipher.update('secret'), cipher.final()]);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.alloc(32, 1), Buffer.alloc(12, 2));
  decipher.setAuthTag(cipher.getAuthTag());
  console.log(encrypted.toString('hex'), decipher.update(encrypted, null, 'utf8') + decipher.final('utf8'));
  const { publicKey, privateKey } = await promisify(crypto.generateKeyPair)('ed25519');
  console.log(crypto.verify(null, Buffer.from('data'), publicKey, crypto.sign(null, Buffer.from('data'), privateKey)));
  const rsa = await promisify(crypto.generateKeyPair)('rsa', { modulusLength: 2048 });
  console.log(crypto.privateDecrypt(rsa.privateKey, crypto.publicEncrypt(rsa.publicKey, Buffer.from('rsa'))).toString());
  console.log(Buffer.from(await crypto.subtle.digest('SHA-1', Buffer.from('text'))).toString('hex'));

  const [cert, key] = [fs.readFileSync('tls-cert.pem'), fs.readFileSync('tls-key.pem')];
  const server = https.createServer({ cert, key }, (request, response) => response.end(`secure ${request.url}`)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const [answer] = await once(https.get({ port, host: 'localhost', family: 4, path: '/path', ca: cert }), 'response');
  console.log(answer.socket.getProtocol(), answer.socket.authorized, (await answer.toArray()).toString());
  const [error] = await once(tls.connect({ port, host: '127.0.0.1' }), 'error');
  console.log(error.code);
  server.close();

  const modern = http2.createSecureServer({ cert, key }, (request, response) => response.end(`${request.httpVersion} ${request.url}`)).listen(0, '127.0.0.1');
  await once(modern, 'listening');
  const session = http2.connect(`https://127.0.0.1:${modern.address().port}`, { ca: cert });
  const texts = await Promise.all([1, 2, 3].map(async (i) => (await session.request({ ':path': `/${i}` }).toArray()).toString()));
  console.log(texts);
  session.close();
  modern.close();
}

main();
