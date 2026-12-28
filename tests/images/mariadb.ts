import { commands, sh } from '../src/commands.ts';

/** It misses the network card, and says when. */
const noNetwork: [RegExp, string][] = [[/^.*\[Warning\] failed to retrieve the MAC address\n/gm, '']];

export default [
  commands('mariadb', {
    version: { run: ['mariadbd', '--version'], replace: noNetwork },
    'client-version': ['mariadb', '--version'],
    'first-start': {
      run: sh`
        docker-entrypoint.sh mariadbd >/tmp/log 2>&1 & server=$!
        until mariadb -h 127.0.0.1 -ujoe -psecret shop -e 'SELECT CURRENT_USER(), DATABASE(), 6 * 7' 2>/dev/null; do sleep 0.1; done
        mariadb -h 127.0.0.1 -ujoe -pwrong shop -e 'SELECT 1'; echo $?
        mariadb -uroot -prooted -e 'SHOW DATABASES'; kill $server; wait $server; echo $?; grep -c 'ready for connections' /tmp/log
      `,
      env: ['MARIADB_ROOT_PASSWORD=rooted', 'MARIADB_USER=joe', 'MARIADB_PASSWORD=secret', 'MARIADB_DATABASE=shop'],
      limit: 300,
    },
  }),
  commands('mariadb-ready', {
    start: '. ./mariadb.sh; start; mariadb -e "SELECT 6 * 7 AS answer"; stop',
    queries: '. ./mariadb.sh; start; mariadb --table --force <queries.sql 2>&1; stop',
    restart: sh`
      . ./mariadb.sh; start; mariadb -e 'CREATE DATABASE d; CREATE TABLE d.t SELECT seq FROM seq_1_to_10000'; stop
      start; mariadb -N -e 'SELECT COUNT(*), SUM(seq) FROM d.t'; stop
    `,
    'crash-recovery': sh`
      . ./mariadb.sh; start; mariadb -e 'CREATE DATABASE d; CREATE TABLE d.t (n INT) ENGINE=InnoDB; INSERT INTO d.t SELECT seq FROM seq_1_to_10000'
      kill -KILL $(pidof mariadbd); wait $server; echo $?; start; mariadb -N -e 'SELECT COUNT(*), SUM(n) FROM d.t'; stop; grep -c 'Starting crash recovery' /tmp/log
    `,
    dump: sh`
      . ./mariadb.sh; start; mariadb -e "CREATE DATABASE d; CREATE TABLE d.t (n INT PRIMARY KEY, name TEXT); INSERT INTO d.t VALUES (1, 'a'), (2, 'b''c')"
      mariadb-dump --skip-dump-date --compact d >dump.sql; cat dump.sql; mariadb -e 'CREATE DATABASE e'; mariadb e <dump.sql; mariadb -e 'SELECT * FROM e.t'; stop
    `,
    'many-inserts': {
      benchmark: '2000 inserts in transactions of their own',
      run: sh`
        . ./mariadb.sh; start --innodb-flush-log-at-trx-commit=0; mariadb -e 'CREATE DATABASE d; CREATE TABLE d.t (n INT PRIMARY KEY, name TEXT)'
        seq 1 2000 | sed "s/.*/INSERT INTO t VALUES (&, 'name &');/" | mariadb d; mariadb -N -e 'SELECT COUNT(*) FROM d.t'; stop
      `,
    },
  }, { files: ['mariadb.sh'] }),
];
