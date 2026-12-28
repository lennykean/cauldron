// What changes on the way of https through Scry, however the bytes arrive.
import assert from 'node:assert/strict';
import { test } from 'node:test';

// The rest of the program expects to be in a worker.
Object.assign(globalThis, { postMessage() {}, addEventListener() {} });
const { Detour, isPlaceholder } = await import('../src/detour.ts');

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
/** Gives the text in parts of a size, and returns what comes out. */
const pass = (text: string, size: number, step: (data: Uint8Array) => Uint8Array): string => {
  let out = '';
  for (let at = 0; at < text.length; at += size) out += Buffer.from(step(bytes(text.slice(at, at + size)))).toString('latin1');
  return out;
};
const make = (port = 443) => new Detour('site.example', port);
const ask = (text: string, port?: number, size = 1000) => { const detour = make(port); return pass(text, size, (data) => detour.toScry(data)); };
const answer = (text: string, size = 1000) => { const detour = make(); return pass(text, size, (data) => detour.fromScry(data)); };

const body = '\0\xff body\r\n\r\nGET / HTTP/1.1\r\nHost: other\r\n\r\n';
const request = `POST /a?b=c%20d HTTP/1.1\r\nX-One: \xe4\r\nHost: Site.example\r\nconnection: keep-alive\r\nAuthorization: Basic x\r\nContent-Length: 50\r\n\r\n${body}`;

test('a request, in parts of any size', () => {
  for (const size of [1, 2, 3, 7, 50, 1000]) {
    assert.equal(ask(request, 443, size), `POST /https/site.example:443/a?b=c%20d HTTP/1.1\r\nHost: scry\r\nConnection: close\r\nX-One: \xe4\r\nAuthorization: Basic x\r\nContent-Length: 50\r\n\r\n${body}`);
  }
  assert.match(ask('GET / HTTP/1.1\r\nHost: site.example:8443\r\n\r\n', 8443), /^GET \/https\/site\.example:8443\/ HTTP/);
});

test('what a browser cannot do', () => {
  for (const text of [
    'GET / HTTP/1.1\r\nHost: evil.example\r\n\r\n', 'GET / HTTP/1.1\r\nHost: site.example:8443\r\n\r\n', 'GET / HTTP/1.1\r\nHost: site.example\r\nHost: evil.example\r\n\r\n',
    'GET / HTTP/1.1\r\nHost:\r\n evil.example\r\n\r\n', 'GET / HTTP/1.1\r\nHost: site.example\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    'CONNECT a:443 HTTP/1.1\r\nHost: a:443\r\n\r\n', 'GET http://a/ HTTP/1.1\r\nHost: site.example\r\n\r\n', 'OPTIONS * HTTP/1.1\r\nHost: site.example\r\n\r\n',
    'PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', '\x16\x03\x01', 'a001 LOGIN', `GET /${'x'.repeat(300_000)}`,
  ]) assert.throws(() => ask(text), { code: 'ERR_NEEDS_BRIDGE' }, text.slice(0, 60));
});

test('an answer, in parts of any size', () => {
  const head = 'HTTP/1.1 302 Found\r\nlocation: http://scry/https/a.example/b?c\r\nX-Location: http://scry/https/x\r\n\r\n';
  for (const size of [1, 2, 3, 7, 50, 1000]) {
    assert.equal(answer(`${head}http://scry/https/`, size), 'HTTP/1.1 302 Found\r\nlocation: https://a.example/b?c\r\nX-Location: http://scry/https/x\r\n\r\nhttp://scry/https/');
    assert.equal(answer(`HTTP/1.1 100 Continue\r\n\r\n${head}`, size), 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 302 Found\r\nlocation: https://a.example/b?c\r\nX-Location: http://scry/https/x\r\n\r\n');
  }
  assert.match(answer('HTTP/1.1 301 Moved\r\nLocation: http://scry/http/a.example/\r\n\r\n'), /Location: http:\/\/a\.example\/\r/);
});

test('an answer that breaks off', () => {
  const detour = make();
  assert.equal(detour.fromScry(bytes('HTTP/1.1 2')).length, 0);
  assert.equal(Buffer.from(detour.rest()).toString(), 'HTTP/1.1 2');
  assert.equal(detour.rest().length, 0);
});

test('which addresses stand for names', () => {
  assert.deepEqual(['198.18.0.2', '198.19.255.255', '198.18.0.1', '198.17.0.2', '198.20.0.1', '10.198.18.1', '::1'].map(isPlaceholder), [true, true, false, false, false, false, false]);
});
