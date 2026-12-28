import { commands, sh } from '../src/commands.ts';

export default [
  commands('httpd', {
    version: ['httpd', '-v'],
    modules: ['httpd', '-M', '-c', 'ServerName localhost'],
    'config-test': 'httpd -t -c "ServerName localhost"; echo "Nonsense on" >bad; httpd -t -f /tmp/bad; echo $?',
    start: '. ./httpd.sh; start; wget -q -O - http://127.0.0.1/; stop',
    headers: { run: sh`. ./httpd.sh; start; wget -S -q -O /dev/null http://127.0.0.1/ 2>&1; wget -q -O - http://127.0.0.1/no 2>&1; stop`, replace: [[/Date: .*/, 'Date: now']] },
    cgi: sh`
      . ./httpd.sh; cd /usr/local/apache2; printf '#!/bin/sh\necho "Content-Type: text/plain"\necho\necho "$REQUEST_METHOD $QUERY_STRING"\ncat\n' >cgi-bin/test; chmod +x cgi-bin/test
      sed -i 's/#\(LoadModule cgid\?_module\)/\1/' conf/httpd.conf; start
      until wget -q -O - 'http://127.0.0.1/cgi-bin/test?a=1' 2>/dev/null; do sleep 0.05; done
      wget -q -O - --post-data 'the body' http://127.0.0.1/cgi-bin/test; echo; stop
    `,
    'prefork': sh`
      . ./httpd.sh; cd /usr/local/apache2; sed -i -e 's/^LoadModule mpm_event/#&/' -e 's/^#\(LoadModule mpm_prefork\)/\1/' conf/httpd.conf; httpd -V 2>/dev/null | grep 'Server MPM'
      start; for i in 1 2 3; do wget -q -O - http://127.0.0.1/ | wc -c; done; ps -o user,comm | grep httpd | sort | uniq; stop
    `,
    password: sh`
      . ./httpd.sh; cd /usr/local/apache2; htpasswd -bcm conf/users joe secret 2>&1; mkdir htdocs/private; echo inside >htdocs/private/index.html
      printf '<Directory /usr/local/apache2/htdocs/private>\nAuthType Basic\nAuthName test\nAuthUserFile conf/users\nRequire valid-user\n</Directory>\n' >>conf/httpd.conf
      start; wget -q -O - http://joe:secret@127.0.0.1/private/; wget -O - http://127.0.0.1/private/ 2>&1 | grep 401; stop
    `,
    'stop-now': '. ./httpd.sh; start; kill $server; wait $server; echo $?; grep -c SIGTERM /tmp/log',
    'apache-bench': {
      benchmark: '2000 requests on 10 connections',
      run: '. ./httpd.sh; start; ab -q -k -c 10 -n 2000 http://127.0.0.1/ 2>&1 | grep -E "(Complete|Failed) requests:|Non-2xx"; stop',
    },
  }, { files: ['httpd.sh'] }),
];
