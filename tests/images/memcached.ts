import { commands, sh } from '../src/commands.ts';

export default [
  commands('memcached', {
    version: ['memcached', '--version'],
    entrypoint: { run: ['-V'], entrypoint: true },
    'set-and-get': sh`
      . ./memcached.sh; start; ask 'set key 0 0 5\r\nvalue\r\nget key\r\nget missing\r\n'; ask 'gets key\r\ndelete key\r\nget key\r\n'; stop
    `,
    commands: sh`
      . ./memcached.sh; start
      ask 'set n 0 0 2\r\n40\r\nincr n 2\r\ndecr n 1\r\nappend n 0 0 1\r\n5\r\nget n\r\nadd n 0 0 1\r\nx\r\nmg n v s t\r\ntouch n 100\r\nbad\r\nflush_all\r\nget n\r\n'; stop
    `,
    expiry: sh`
      . ./memcached.sh; start; ask 'set key 0 2 1\r\nx\r\nget key\r\n'; until ask 'get key\r\n' | grep -q ^END; do sleep 0.1; done; echo gone; stop
    `,
    'large-values': sh`
      . ./memcached.sh; start -t 2; head -c 900000 /dev/zero | tr '\0' x >value
      { printf 'set large 0 0 900000\r\n'; cat value; printf '\r\nget large\r\nquit\r\n'; } | nc 127.0.0.1 11211 | tail -n +3 | head -c 900000 | cmp - value && echo same; stop
    `,
    'many-keys': {
      benchmark: 'Stores 50,000 values',
      run: sh`
        . ./memcached.sh; start; seq 1 50000 | awk '{ printf "set key%d 0 0 5 noreply\r\nvalue\r\n", $1 } END { printf "get key777\r\nquit\r\n" }' | nc 127.0.0.1 11211
        ask 'stats\r\n' | grep curr_items; stop
      `,
    },
  }, { files: ['memcached.sh'] }),
];
