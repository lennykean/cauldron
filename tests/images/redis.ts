import { commands, sh } from '../src/commands.ts';

export default [
  commands('redis', {
    version: ['redis-server', '--version'],
    'cli-version': ['redis-cli', '--version'],
    entrypoint: { run: ['redis-cli', '--version'], entrypoint: true },
    'entrypoint-server': {
      run: sh`
        docker-entrypoint.sh redis-server >/tmp/log 2>&1 &
        until redis-cli ping >/dev/null 2>&1; do sleep 0.05; done
        redis-cli set key value; ps -o user,args | grep '^redis'; redis-cli save; ls -l dump.rdb | cut -c 1-20
        redis-cli shutdown; wait $!; echo $?; head -n 1 /tmp/log
      `,
      files: [],
    },
    start: '. ./redis.sh; start; redis-cli ping; redis-cli echo hello; stop',
    log: {
      run: sh`. ./redis.sh; start --dir /tmp; kill $server; wait $server; echo $?; grep -E 'Running mode|Ready to|SIGTERM|bye' log`,
      replace: [[/^\d+:(\w) .*? (?=[*#] )/gm, 'PID:$1 TIME '], [/^\d+:signal-handler \(\d+\)/gm, 'PID:signal-handler (TIME)']],
    },
    refused: 'redis-cli ping; echo $?',

    strings: sh`
      . ./redis.sh; start
      redis-cli <<END
      SET key value
      GET key
      GET missing
      APPEND key s
      GETRANGE key 1 3
      INCR counter
      INCRBY counter 41
      INCRBYFLOAT float 1.5
      MSET a 1 b 2
      MGET a b c
      DEL a b
      EXISTS a key
      TYPE key
      INCR key
      SETEX short 100 x
      PERSIST short
      EXPIREAT short 4000000000
      EXPIRETIME short
      END
      stop
    `,
    collections: sh`
      . ./redis.sh; start
      redis-cli <<END
      RPUSH list a b c d
      LRANGE list 1 -1
      LPOP list
      HSET hash name Ann age 30
      HGETALL hash
      SADD set1 a b c
      SADD set2 b c d
      SINTERCARD 2 set1 set2
      ZADD scores 3 cy 1 ann 2 bob
      ZRANGE scores 0 -1 WITHSCORES
      ZRANGEBYSCORE scores (1 +inf
      XADD stream 1-1 field value
      XRANGE stream - +
      PFADD unique a b c a
      PFCOUNT unique
      SETBIT bits 7 1
      BITCOUNT bits
      GEOADD places 13.4 52.5 Berlin 2.35 48.86 Paris
      GEODIST places Berlin Paris km
      SORT set1 ALPHA DESC
      END
      stop
    `,
    transaction: sh`. ./redis.sh; start; printf 'MULTI\nSET a 1\nINCR a\nEXEC\nMULTI\nINCR a\nDISCARD\nGET a\n' | redis-cli; stop`,
    lua: sh`
      . ./redis.sh; start
      redis-cli eval 'local sum = 0; for i = 1, 100000 do sum = sum + i end; return sum' 0
      redis-cli eval 'redis.call("SET", KEYS[1], ARGV[1]); return {redis.call("GET", KEYS[1]), cjson.encode({1, 2})}' 1 key value
      redis-cli eval 'error("wrong")' 0
      stop
    `,
    expiry: sh`
      . ./redis.sh; start; redis-cli set key value px 200; redis-cli get key; until_says 0 redis-cli exists key; redis-cli get key
      stop
    `,
    blocking: sh`
      . ./redis.sh; start; redis-cli blpop list 0 >got & client=$!
      until_says blocked_clients:1 redis-cli info clients; redis-cli rpush list first; wait $client; cat got; stop
    `,
    'publish-subscribe': sh`
      . ./redis.sh; start; redis-cli subscribe news >got & client=$!
      until_says '^1$' redis-cli publish news hello; until_says hello cat got; kill $client; cat got; stop
    `,
    'unix-socket': '. ./redis.sh; start --unixsocket /tmp/redis.sock; redis-cli -s /tmp/redis.sock ping; stop',
    modules: sh`
      . ./redis.sh; for module in /usr/local/lib/redis/modules/*.so; do set -- "$@" --loadmodule $module; done; start "$@"
      redis-cli json.set doc '$' '{"name": "Ann", "tags": ["a", "b"]}'; redis-cli json.get doc '$.tags[1]'
      redis-cli ft.create people on json prefix 1 doc schema '$.name' as name text; until_says percent_indexed redis-cli ft.info people
      redis-cli ft.search people ann; redis-cli bf.add bloom x; redis-cli bf.exists bloom x; stop
    `,

    // A snapshot is written by a child from a fork.
    snapshot: sh`
      . ./redis.sh; start --dir /tmp; seq 1 20000 | sed 's/.*/SET key& &/' | redis-cli --pipe | tail -n 1
      redis-cli bgsave; until_says rdb_bgsave_in_progress:0 redis-cli info persistence
      redis-cli info persistence | grep last_bgsave_status; stop
      redis-check-rdb dump.rdb | grep -E 'keys read|expires|OK'; start --dir /tmp; redis-cli dbsize; redis-cli get key777; stop
    `,
    'append-only': sh`
      . ./redis.sh; start --appendonly yes --appendfsync always; redis-cli set key value; redis-cli incr counter
      kill -KILL $server; wait $server 2>/dev/null; echo $?; ls appendonlydir
      start --appendonly yes; redis-cli get key; redis-cli bgrewriteaof
      until_says aof_rewrite_in_progress:0 redis-cli info persistence; redis-cli get counter; stop
    `,
    replication: sh`
      . ./redis.sh; start; redis-cli set key value; redis-server --port 6380 --save '' --replicaof 127.0.0.1 6379 >replica 2>&1 &
      until_says master_link_status:up redis-cli -p 6380 info replication; redis-cli -p 6380 get key
      redis-cli set later 1; until_says 1 redis-cli -p 6380 get later; redis-cli -p 6380 set x 1; redis-cli wait 1 0
      redis-cli -p 6380 shutdown; stop
    `,
    'maximum-memory': sh`
      . ./redis.sh; start --maxmemory 5mb --maxmemory-policy allkeys-lru
      seq 1 100000 | sed 's/.*/SET key& xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/' | redis-cli --pipe | tail -n 1
      [ $(redis-cli dbsize) -lt 60000 ] && echo 'old keys are gone'; stop
    `,
    threads: '. ./redis.sh; start --io-threads 3; redis-benchmark -n 2000 -c 20 -t set,get --csv | cut -d, -f1; stop',

    // Times.
    pipe: {
      benchmark: 'Reads 200,000 commands from a pipe',
      run: sh`. ./redis.sh; start; seq 1 200000 | sed 's/.*/SET key& &/' | redis-cli --pipe | tail -n 1; redis-cli dbsize; stop`,
    },
    benchmark: {
      benchmark: '40,000 requests from 20 connections',
      run: sh`. ./redis.sh; start; redis-benchmark -n 10000 -c 20 -t set,get,incr,lpush --csv | cut -d, -f1; stop`,
    },
  }, { files: ['redis.sh'] }),
];
