import { commands, sh } from '../src/commands.ts';

/** Lines like `2026/12/23 21:48:03 [notice] 1#1: ...` */
const logLines: [RegExp, string][] = [
  [/^\d+\/\d+\/\d+ \d+:\d+:\d+ (\[\w+\]) \d+#\d+: (\*\d+ )?/gm, '$1 '],
  [/\[\d+\/\w+\/\d+:[\d:]+ \+0000\]/g, '[now]'],
];

export default [
  commands('nginx', {
    version: ['nginx', '-v'],
    'config-test': ['nginx', '-t'],
    'config-error': { run: 'echo "bad" >/tmp/bad.conf; nginx -t -c /tmp/bad.conf; echo $?', replace: logLines },
    entrypoint: { run: ['nginx', '-t'], entrypoint: true },
    'entrypoint-template': {
      run: sh`
        mkdir /etc/nginx/templates; echo 'server { listen \${PORT}; return 200 "\${TEXT}\n"; }' >/etc/nginx/templates/default.conf.template
        /docker-entrypoint.sh nginx -g 'daemon off;' >/dev/null 2>&1 &
        until curl -s http://127.0.0.1:8080/; do sleep 0.05; done; kill -QUIT $!; wait $!; echo $?
      `,
      env: ['PORT=8080', 'TEXT=from the environment'],
    },
    static: '. ./nginx.sh; start; get -i http://127.0.0.1/; stop',
    wget: '. ./nginx.sh; start; wget -qO- http://127.0.0.1/ | head -n 4; stop',
    missing: '. ./nginx.sh; start; get -i http://127.0.0.1/missing; stop',
    log: {
      run: '. ./nginx.sh; start; curl -s http://127.0.0.1/nothing -o /dev/null; stop; grep -v access /tmp/nginx.log | grep -E "using|OS|start worker processes|failed|quit"',
      replace: [...logLines, [/OS: Linux .*/, 'OS: Linux'], [/signal \d+ \(SIGQUIT\).*/g, 'SIGQUIT']],
    },
    // The image has links from its log files to /dev/stdout and /dev/stderr.
    'access-log': {
      run: sh`
        . ./nginx.sh; nginx -g 'daemon off;' 2>/dev/null & server=$!; until curl -s -A test -o /dev/null http://127.0.0.1/; do sleep 0.02; done
        for path in 50x.html 'no?a=1'; do curl -s -A test "http://127.0.0.1/$path" -o /dev/null; done; stop
      `,
      replace: logLines,
    },
    large: sh`
      . ./nginx.sh; dd if=/dev/urandom of=/usr/share/nginx/html/large bs=1M count=20 2>/dev/null; start
      cd /usr/share/nginx/html; [ "$(curl -s http://127.0.0.1/large | md5sum)" = "$(md5sum <large)" ] && echo same
      [ "$(curl -s -r 1000000-1999999 http://127.0.0.1/large | md5sum)" = "$(tail -c +1000001 large | head -c 1000000 | md5sum)" ] && echo same
      stop
    `,
    cached: sh`
      . ./nginx.sh; start; tag=$(curl -sI http://127.0.0.1/ | sed -n 's/^ETag: \(.*\)\r/\1/p')
      curl -s -o /dev/null -w '%{http_code} %{size_download}\n' -H "If-None-Match: $tag" http://127.0.0.1/; stop
    `,
    gzip: sh`
      . ./nginx.sh; configure 'gzip on; gzip_types text/plain; server { listen 80; root /srv; }'
      mkdir -p /srv; seq 1 100000 >/srv/numbers.txt; start
      curl -s -H 'Accept-Encoding: gzip' http://127.0.0.1/numbers.txt >answer; [ $(wc -c <answer) -lt 300000 ] && echo smaller
      gunzip <answer | cmp - /srv/numbers.txt && echo same; stop
    `,
    'keep-alive': sh`
      . ./nginx.sh; start; curl -s -o /dev/null -w '%{num_connects} %{http_version}\n' 'http://127.0.0.1/?[1-5]'; stop
    `,
    parallel: sh`
      . ./nginx.sh; start
      curl -s -Z --parallel-max 50 -o /dev/null -w '%{http_code}\n' 'http://127.0.0.1/?[1-300]' | sort | uniq -c; stop
    `,
    users: sh`. ./nginx.sh; start; ps -o user,args | grep '[n]ginx:' | sort -u; stop`,
    reload: sh`
      . ./nginx.sh; configure 'server { listen 80; return 200 "old\n"; }'; start; curl -s http://127.0.0.1/
      configure 'server { listen 80; return 200 "new\n"; }'; kill -HUP $server
      until curl -s http://127.0.0.1/ | grep new; do sleep 0.02; done; stop
    `,
    'graceful-quit': sh`
      . ./nginx.sh; head -c 3000000 /dev/zero >/usr/share/nginx/html/large; start
      curl -s --limit-rate 2M -o copy http://127.0.0.1/large & client=$!
      until [ -s copy ]; do sleep 0.02; done; stop; wait $client; wc -c <copy
    `,
    proxy: {
      run: sh`
        . ./nginx.sh; cp proxy.conf /etc/nginx/conf.d/default.conf; start
        for i in 1 2 3 4; do curl -s http://127.0.0.1/path?$i; done | cut -d' ' -f1 | sort | uniq -c
        curl -s http://127.0.0.1/path | cut -d' ' -f2-; curl -sI http://127.0.0.1/ | grep X-Through
        curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1/down/; stop
      `,
      files: ['nginx.sh', 'proxy.conf'],
    },
    tls: {
      run: sh`
        . ./nginx.sh; configure 'server { listen 80; listen 443 ssl; http2 on; ssl_certificate /tmp/tls-cert.pem; ssl_certificate_key /tmp/tls-key.pem; root /usr/share/nginx/html; }'
        start; curl -s --cacert tls-cert.pem -o /dev/null -w '%{http_code} %{http_version} %{ssl_verify_result}\n' https://localhost/
        curl -sS https://localhost/ 2>&1 | head -n 1; stop
      `,
      files: ['nginx.sh', 'tls-cert.pem', 'tls-key.pem'],
    },
    threads: sh`
      . ./nginx.sh; configure 'server { listen 80; root /srv; aio threads; sendfile off; directio 512; }'
      mkdir -p /srv; seq 1 200000 >/srv/numbers; start; curl -s http://127.0.0.1/numbers | cmp - /srv/numbers && echo same; stop
    `,
    javascript: sh`
      . ./nginx.sh; echo 'export default { hello: (r) => r.return(200, JSON.stringify({ uri: r.uri, sum: [1, 2, 3].reduce((a, b) => a + b) }) + "\n") };' >/etc/nginx/hello.js
      sed -i '1i load_module modules/ngx_http_js_module.so;' /etc/nginx/nginx.conf
      configure 'js_import hello.js; server { listen 80; location / { js_content hello.hello; } }'; start; curl -s http://127.0.0.1/path; stop
    `,

    // Times.
    requests: {
      benchmark: '3000 requests on one connection',
      run: sh`. ./nginx.sh; start; curl -s 'http://127.0.0.1/?[1-3000]' -o /dev/null -w '%{http_code}\n' | sort | uniq -c; stop`,
    },
    download: {
      benchmark: 'Downloads 200 MB',
      run: sh`. ./nginx.sh; truncate -s 200M /usr/share/nginx/html/zeros; start; curl -s http://127.0.0.1/zeros | wc -c; stop`,
    },
  }, { files: ['nginx.sh'] }),
];
