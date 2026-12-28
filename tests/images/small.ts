import { commands, sh } from '../src/commands.ts';

export default [
  commands('hello-world', {
    entrypoint: { run: [], entrypoint: true },
    hello: ['/hello'],
  }),
  // This one only has a server. Another image has a client next to it.
  commands('traefik-whoami', {
    help: { run: ['--help'], entrypoint: true },
  }),
  commands('whoami', {
    server: {
      run: sh`
        whoami --port 8080 --name test 2>/dev/null & until wget -q -O /dev/null http://127.0.0.1:8080/ 2>/dev/null; do sleep 0.02; done
        wget -q -O - http://127.0.0.1:8080/path; wget -q -O - http://127.0.0.1:8080/api; echo; wget -q -O - 'http://127.0.0.1:8080/data?size=100&unit=KB' | wc -c; wget -q -O - http://127.0.0.1:8080/health; echo $?
      `,
      replace: [[/(remoteAddr\W+127.0.0.1:)\d+/gi, '$1N']],
    },
  }),
];
