import { commands, sh } from '../src/commands.ts';

export default [
  commands('caddy', {
    version: ['caddy', 'version'],
    validate: { run: 'caddy validate --config Caddyfile 2>&1 | tail -n 1; printf ":80 {\\n  nonsense\\n}\\n" >bad; caddy validate --config bad --adapter caddyfile 2>&1 | grep -o "adapting.*"' },
    adapt: 'caddy adapt --config /etc/caddy/Caddyfile',
    fmt: { run: ['caddy', 'fmt', '-'], input: ':80 {\nrespond "x"\n}\n' },
    'hash-password': { run: 'caddy hash-password --plaintext secret | cut -c 1-7' },
    start: '. ./caddy.sh; start --config /etc/caddy/Caddyfile; wget -q -O - http://127.0.0.1/ | head -n 3; stop',
    routes: sh`
      . ./caddy.sh; mkdir -p /srv/files; seq 1 20000 >/srv/files/numbers.txt; start
      wget -q -O - 'http://127.0.0.1/path?a=5'; echo; for i in 1 2 3 4; do wget -q -O - http://127.0.0.1/api/x; echo; done | sort | uniq -c
      wget -q -O - http://127.0.0.1/files/numbers.txt | cmp - /srv/files/numbers.txt && echo same
      wget -q -O - --header 'Accept-Encoding: gzip' http://127.0.0.1/files/numbers.txt | gunzip | md5sum
      wget -q -O - http://127.0.0.1/files/ | grep -c numbers.txt; wget -O - http://127.0.0.1/files/no 2>&1 | grep 404; stop
    `,
    reload: sh`
      . ./caddy.sh; echo ':80 { 
        respond old
      }' >Caddyfile; start; wget -q -O - http://127.0.0.1/; echo; sed -i s/old/new/ Caddyfile; caddy reload 2>/dev/null
      wget -q -O - http://127.0.0.1/; echo; wget -q -O - http://127.0.0.1:2019/config/apps/http/servers/srv0/listen; stop
    `,
    'file-server': sh`
      mkdir site; echo hello >site/index.html; caddy file-server --root site --listen 127.0.0.1:8080 >/dev/null 2>&1 &
      until wget -q -O - http://127.0.0.1:8080/ 2>/dev/null; do sleep 0.05; done; kill $!; wait $!; echo $?
    `,
    respond: sh`
      caddy respond --listen 127.0.0.1:8080 --status 200 --body 'fixed answer' >/dev/null 2>&1 &
      until wget -q -O - http://127.0.0.1:8080/ 2>/dev/null; do sleep 0.05; done; echo; kill $!; wait $!; echo $?
    `,
    tls: sh`
      . ./caddy.sh; echo '{
        skip_install_trust
      }
      http://localhost, http://127.0.0.1 {
        respond plain
      }
      https://localhost {
        tls internal
        respond "secure {http.request.tls.version}"
      }' >Caddyfile; start; until [ -s /data/caddy/pki/authorities/local/root.crt ]; do sleep 0.05; done
      cat /data/caddy/pki/authorities/local/root.crt >>/etc/ssl/certs/ca-certificates.crt
      until wget -q -O - https://localhost/ 2>/dev/null; do sleep 0.1; done; echo; stop
    `,
    requests: {
      benchmark: '300 requests, one process for each',
      run: '. ./caddy.sh; start; i=0; while [ $i -lt 300 ]; do wget -q -O /dev/null http://127.0.0.1/api/$i || echo failed; i=$((i + 1)); done; echo $i; stop',
    },
  }, { files: ['caddy.sh', 'Caddyfile'] }),
];
