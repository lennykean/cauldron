import { commands, sh } from '../src/commands.ts';

/** Without times and process numbers, the server's log is always the same. */
const log: [RegExp, string][] = [
  [/^\d+-\d+-\d+ [\d:.]+ UTC \[\d+\] /gm, ''],
  [/^LOG: {2}checkpoint .*\n/gm, ''],
  [/\(PID \d+\)/g, '(PID N)'],
  [/ at \d+-\d+-\d+ [\d:.]+ UTC/g, ''],
];

export default [
  commands('postgres', {
    version: 'postgres --version; psql --version',
    entrypoint: { run: ['psql', '--version'], entrypoint: true },
    initdb: { run: ['initdb', '-D', '/tmp/data', '--auth=trust'], user: 'postgres', replace: log },
    'single-user': {
      run: sh`
        initdb -D /tmp/data --auth=trust >/dev/null; echo 'SELECT 6 * 7 AS answer, version();' | postgres --single -D /tmp/data postgres
      `,
      user: 'postgres',
      replace: log,
    },
    'first-start': {
      run: sh`
        . ./postgres.sh; mkdir -p /docker-entrypoint-initdb.d
        echo "CREATE TABLE made (n int); INSERT INTO made VALUES (42);" >/docker-entrypoint-initdb.d/1.sql
        echo 'psql -U $POSTGRES_USER $POSTGRES_DB -c "UPDATE made SET n = n + 1"' >/docker-entrypoint-initdb.d/2.sh
        docker-entrypoint.sh postgres >/tmp/log 2>&1 & server=$!; wait_for_server
        psql -h 127.0.0.1 -U joe shop -c 'SELECT current_user, current_database(), n FROM made'
        PGPASSWORD=wrong psql -h 127.0.0.1 -U joe shop -c 'SELECT 1'; stop
        grep -E 'init process complete|/docker-entrypoint.sh:|/usr/local/bin/docker-entrypoint.sh:' /tmp/log
      `,
      env: ['POSTGRES_USER=joe', 'POSTGRES_PASSWORD=secret', 'POSTGRES_DB=shop', 'PGPASSWORD=secret', 'POSTGRES_HOST_AUTH_METHOD=scram-sha-256'],
      files: ['postgres.sh'],
    },
  }),

  commands('postgres-ready', {
    start: '. ./postgres.sh; start; sql -c "SELECT 1 + 1 AS sum"; stop',
    // `pg_isready` connects while it waits, and leaves traces.
    log: { run: `. ./postgres.sh; start; stop; grep -v -E 'starting up|"root"' /tmp/log`, replace: log },
    processes: sh`. ./postgres.sh; start; ps -o user,args | grep '[p]ostgres: ' | grep -v root | sort; stop`,
    queries: '. ./postgres.sh; start; sql -a -f queries.sql 2>&1; stop',
    functions: '. ./postgres.sh; start; sql -a -f functions.sql 2>&1; stop',
    restart: sh`
      . ./postgres.sh; start; sql -c 'CREATE TABLE t AS SELECT generate_series(1, 10000) n'; stop
      start; sql -At -c 'SELECT count(*), sum(n) FROM t'; stop
    `,
    'crash-recovery': {
      run: sh`
        . ./postgres.sh; start; sql -c 'CREATE TABLE t AS SELECT generate_series(1, 10000) n'
        for pid in $(pidof postgres); do kill -KILL $pid; done; wait $server; echo $?
        : >/tmp/log; start; sql -At -c 'SELECT count(*), sum(n) FROM t'; stop; grep -E 'recovery|interrupted' /tmp/log | grep -v Consistent
      `,
      replace: log,
    },
    'backend-crash': sh`
      . ./postgres.sh; start; sql -c 'CREATE TABLE t AS SELECT 1 n'; sql -At -c 'SELECT pg_backend_pid()' -c 'SELECT pg_sleep(1000)' >pid 2>/dev/null &
      until [ -s pid ]; do sleep 0.02; done; kill -KILL $(cat pid); wait $!; echo $?
      until sql -At -c 'SELECT n FROM t' 2>/dev/null; do sleep 0.05; done; stop
    `,
    'copy-data': sh`
      . ./postgres.sh; start; sql -c 'CREATE TABLE t (n int, name text)'
      seq 1 50000 | awk '{ print $1 "\tname " $1 }' | sql -c 'COPY t FROM STDIN'
      sql -At -c 'SELECT count(*), max(length(name)) FROM t'; sql -c 'COPY (SELECT * FROM t ORDER BY n) TO STDOUT' | md5sum; stop
    `,
    dump: sh`
      . ./postgres.sh; start; sql -c "CREATE TABLE t (n int PRIMARY KEY, name text DEFAULT 'x')" -c 'INSERT INTO t SELECT generate_series(1, 3)'
      pg_dump -U postgres -h 127.0.0.1 --restrict-key=test postgres >dump.sql; grep -v ^-- dump.sql | grep .
      sql -c 'CREATE DATABASE copy'; sql -d copy -f dump.sql >/dev/null; sql -d copy -c 'TABLE t'
      pg_dump -U postgres -h 127.0.0.1 -Fc postgres | pg_restore -l | grep -c TABLE; stop
    `,
    'sort-on-disk': sh`
      . ./postgres.sh; start; sql -At -c "SET work_mem = '64kB'" -c "SELECT md5(string_agg(n::text, ',')) FROM (SELECT n FROM generate_series(1, 100000) n ORDER BY md5(n::text)) s"; stop
    `,
    parallel: sh`
      . ./postgres.sh; start; sql <<END
      CREATE TABLE t AS SELECT n, n % 10 AS g FROM generate_series(1, 200000) n;
      ANALYZE t;
      SET parallel_setup_cost = 0; SET parallel_tuple_cost = 0; SET min_parallel_table_scan_size = 0;
      EXPLAIN (COSTS OFF) SELECT g, sum(n) FROM t GROUP BY g;
      SELECT g, sum(n) FROM t GROUP BY g ORDER BY g LIMIT 3;
      END
      stop
    `,
    'compiled-queries': sh`
      . ./postgres.sh; start -c jit_above_cost=0 -c jit_optimize_above_cost=0 -c jit_inline_above_cost=0
      sql -At -c 'SELECT sum(n * 2 + 1), avg(sqrt(n)) FROM generate_series(1, 50000) n WHERE n % 3 = 0'
      sql -At -c 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF, BUFFERS OFF) SELECT sum(n) FROM generate_series(1, 10) n' | grep -E 'JIT|Options'; stop
    `,
    'listen-notify': {
      run: sh`
        . ./postgres.sh; start; (echo 'LISTEN news;'; until [ -e sent ]; do sleep 0.02; done; echo 'SELECT 1;') | sql -At >got &
        until_says 1 "SELECT count(*) FROM pg_stat_activity WHERE query = 'LISTEN news;' AND state = 'idle'"
        sql -c "NOTIFY news, 'hello'"; touch sent; wait $!; cat got; stop
      `,
      replace: [[/PID \d+/, 'PID N']],
    },
    locks: sh`
      . ./postgres.sh; start -c deadlock_timeout=100ms; sql -c 'CREATE TABLE t (id int, n int)' -c 'INSERT INTO t VALUES (1, 0), (2, 0)'
      for i in 1 2 3 4 5 6; do
        sql -c 'DO $$ BEGIN FOR i IN 1..50 LOOP UPDATE t SET n = n + 1 WHERE id = 1; COMMIT; END LOOP; END $$' & jobs="$jobs $!"
      done
      wait $jobs; sql -At -c 'SELECT n FROM t WHERE id = 1'
      sql -c 'BEGIN' -c 'UPDATE t SET n = 1 WHERE id = 1' -c 'SELECT pg_sleep(0.5)' -c 'UPDATE t SET n = 1 WHERE id = 2' -c 'COMMIT' >/dev/null 2>one & first=$!
      sql -c 'BEGIN' -c 'UPDATE t SET n = 2 WHERE id = 2' -c 'SELECT pg_sleep(0.5)' -c 'UPDATE t SET n = 2 WHERE id = 1' -c 'COMMIT' >/dev/null 2>two; wait $first
      cat one two | grep ERROR; stop
    `,
    pgbench: sh`
      . ./postgres.sh; start; pgbench -U postgres -i -q postgres 2>&1 | grep -v -E 'elapsed|done in'
      pgbench -U postgres -c 4 -j 2 -t 50 postgres 2>&1 | grep transactions; stop
    `,

    // Times.
    transactions: {
      benchmark: 'pgbench: 1000 transactions from 4 clients',
      run: '. ./postgres.sh; start -c fsync=off; pgbench -U postgres -i -q postgres >/dev/null 2>&1; pgbench -U postgres -c 4 -j 2 -t 250 postgres 2>&1 | grep actually; stop',
    },
    'large-query': {
      benchmark: 'Sorts and joins a million rows',
      run: sh`
        . ./postgres.sh; start; sql -At -c "SELECT count(*), sum(a.n) FROM generate_series(1, 1000000) a(n) JOIN generate_series(1, 1000000, 7) b(n) USING (n)"
        sql -At -c "SELECT max(n) FROM (SELECT n FROM generate_series(1, 500000) n ORDER BY -n OFFSET 10) s"; stop
      `,
    },
  }, { files: ['postgres.sh'] }),
];
