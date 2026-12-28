// Runs our curl in a container, against a server on this PC. With cauldron-bridge it encrypts
// itself, and without the bridge it goes through Scry. A script must not notice which it is.
//
// CURL=FILE takes that program, to try out changes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { SITE } from './bridge-off.ts';
import { runWithNetwork } from './network.ts';
import { HOST, PASSWORD, startServer, type TestServer, USER } from './server.ts';

const OURS = '/opt/cauldron/etc/ca-certificates.crt';
const ENV = ['PATH=/opt/cauldron/bin:/usr/bin:/bin', 'HOME=/home/dev', 'LANG=C.UTF-8'];

const folder = process.env.CURL ? '' : execFileSync('sh', [resolve(import.meta.dirname, '../programs.sh')], { encoding: 'utf8' }).trim();
const curl = readFileSync(process.env.CURL ?? `${folder}/bin/curl`);
let server: TestServer;
before(async () => (server = await startServer()));
after(() => server.close());

/** Runs a script with curl. $S is the address of the server with TLS, and $H that without. */
async function runCurl(script: string, bridge: boolean, files = {}): Promise<{ output: string; log: string[] }> {
  const host = bridge ? HOST : SITE;
  const variables = `S=https://${host}:${server.https} H=http://${HOST}:${server.http} U=https://${host}:${server.untrusted}\n`;
  const { output, log } = await runWithNetwork(server, variables + script, {
    bridge, env: ENV, files: { '/opt/cauldron/bin/curl': { content: curl, mode: 0o755 }, ...files },
  });
  const plain = output.replaceAll(`${host}:${server.https}`, 'SERVER');
  return { output: plain, log };
}

for (const bridge of [true, false]) {
  test(`fetches, sends and follows, with the bridge ${bridge ? 'on' : 'off'}`, async () => {
    const { output, log } = await runCurl(`
      alias c='curl -sS --cacert /authority.pem'
      c $S/hello
      c -o /dev/null -w '%{http_code} %{num_redirects}\\n' $S/redirect
      c -L -w '%{num_redirects} %{url_effective}\\n' $S/redirect
      c -L --max-redirs 3 $S/loop || echo "=> $?"
      c -u '${USER}:${PASSWORD}' $S/auth
      c -u '${USER}:wrong' -w '%{http_code}\\n' $S/auth
      c -f $S/missing || echo "=> $?"
      c --compressed $S/gzip
      echo short | c -T - $S/upload
      seq 300000 | c --data-binary @- $S/upload
      seq 300000 > file
      c -T file $S/upload
      c -F file=@file -F name=value $S/upload | cut -d, -f2
      c -X DELETE $S/upload | cut -d, -f1
      c $S/large | sha256sum
      c $S/hello $S/hello -w '%{num_connects}\\n'
      c -H 'X-Mine: yes' $S/headers | grep -o '"x-mine": "yes"'`, bridge);
    assert.deepEqual(log, []);
    const digest = (text: string) => execFileSync('shasum', ['-a', '256'], { input: text, encoding: 'utf8' }).split(' ')[0];
    const numbers = Array.from({ length: 300000 }, (_, index) => `${index + 1}\n`).join('');
    const large = Buffer.alloc(306 * 64 * 1024, Buffer.from(execFileSync('sh', ['-c', 'printf large | shasum -a 512'], { encoding: 'utf8' }).split(' ')[0]!, 'hex'));
    assert.equal(output, [
      'Hello',
      '302 0',
      'Hello', `1 https://SERVER/hello`,
      'curl: (47) Maximum (3) redirects followed', '=> 47',
      'Welcome',
      'Who are you?', '401',
      'curl: (22) The requested URL returned error: 404', '=> 22',
      'Hello, packed',
      // Scry collects an upload before it sends it.
      `PUT 6 bytes, ${bridge ? 'chunked' : 'known length'}, no type, ${digest('short\n')}`,
      `POST ${numbers.length} bytes, known length, application/x-www-form-urlencoded, ${digest(numbers)}`,
      `PUT ${numbers.length} bytes, known length, no type, ${digest(numbers)}`,
      ' known length',
      'DELETE 0 bytes',
      `${execFileSync('shasum', ['-a', '256'], { input: large, encoding: 'utf8' }).split(' ')[0]}  -`,
      'Hello', '1', 'Hello', '0',
      '"x-mine": "yes"',
      '',
    ].join('\n'));
  });
}

test('checks certificates', async () => {
  const { output } = await runCurl(`
    curl -sS $S/hello || echo "=> $?"
    curl -sS --cacert /authority.pem $U/hello || echo "=> $?"
    curl -sSk $U/hello
    SSL_CERT_FILE=/authority.pem curl -sS $S/hello
    CURL_CA_BUNDLE=/authority.pem curl -sS $S/hello
    mkdir -p /etc/ssl/certs && cp /authority.pem /etc/ssl/certs/ca-certificates.crt
    curl -sS $S/hello
    curl -sS https://127.0.0.1:1 || echo "=> $?"`, true, { [OURS]: { content: Buffer.from('') } });
  const lines = output.split('\n');
  assert.match(lines[0]!, /^curl: \((60|77)\)/);
  assert.match(lines.find((line) => line.startsWith('=>'))!, /^=> (60|77)$/);
  assert.equal(lines.filter((line) => line === 'Hello').length, 4, output);
  assert.match(output, /=> 7\n$/);
});

test('our own list has Mozilla\'s authorities', { skip: !folder }, () => {
  const list = readFileSync(`${folder}/etc/ca-certificates.crt`, 'utf8');
  assert.ok(list.split('-----BEGIN CERTIFICATE-----').length > 100);
});
