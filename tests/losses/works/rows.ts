// Transactions in databases: SQLite with both of its journals, and Postgres.
import { setTimeout as sleep } from 'node:timers/promises';
import { docker, follow, keep, type Cauldron } from '../cauldron.ts';
import type { Confirmed, Finding, Work } from '../work.ts';
import { program } from './programs.ts';

const NOTHING: Confirmed = { version: 0, at: -Infinity };

/** The most rows that rows.py writes in one transaction. */
const MOST_AT_ONCE = 19;

/** With `full`, SQLite may lose the last transaction of the journal "delete" in a power cut, see rows.py. Then this only counts it. */
export function sqlite(synchronous: 'full' | 'extra' = 'extra'): Work {
  const python = ['python', '-c', program('rows.py')];
  /** The last row, for each kind of journal. */
  let confirmed = new Map<string, Confirmed>();

  return {
    name: 'sqlite',

    async prepare(cauldron) {
      await keep(cauldron, 'sqlite', ['-v', 'sqlite:/data'], 'python:3.13-alpine', ['sleep', '1000000']);
    },

    async work(cauldron, random, note) {
      const problem = await follow(cauldron, 'sqlite', [...python, 'work', `${random(1 << 30)}`, '/data', synchronous], (line) => {
        const [, mode, row] = line.split(' ');
        confirmed.set(mode!, { version: Number(row), at: performance.now() });
        note();
      });
      if (problem.includes('Traceback')) throw new Error(problem);
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      await docker(cauldron, ['start', 'sqlite']);
      const look: Record<string, { problems: string[]; rows: number; wrong: number[] }> = JSON.parse(await docker(cauldron, ['exec', 'sqlite', ...python, 'look', '/data']));
      for (const [mode, { problems, rows, wrong }] of Object.entries(look)) {
        const last = confirmed.get(mode) ?? NOTHING;
        if (problems.length) found.push({ kind: 'damaged', wasSafe: true, text: `The database with the journal "${mode}": ${problems.join('; ')}` });
        else if (rows < last.version) found.push({ kind: 'lost', wasSafe: synchronous === 'extra' || mode !== 'delete' || last.version - rows > MOST_AT_ONCE, age: end - last.at, text: `The database with the journal "${mode}" has ${rows} rows, and ${last.version} were confirmed` });
        if (wrong.length) found.push({ kind: 'damaged', wasSafe: true, text: `The database with the journal "${mode}" has wrong rows: ${wrong.join(', ')}` });
      }
      confirmed = new Map(Object.entries(look).map(([mode, { rows }]) => [mode, { version: rows, at: -Infinity }]));
      return found;
    },
  };
}

const TABLE = 'create table if not exists rows (id int primary key, text text)';
const TEXT = 'repeat(md5(id::text), id % 90)';
/** Every row is a transaction of its own. */
const INSERT = `i=$1; while :; do i=$((i + 1)); echo "insert into rows select id, ${TEXT} from (values ($i)) as new (id) returning id;"; done | psql -h localhost -U postgres -qtA`;

export function postgres(): Work {
  let confirmed = NOTHING;

  const query = async (cauldron: Cauldron, sql: string) => (await docker(cauldron, ['exec', 'db', 'psql', '-h', 'localhost', '-U', 'postgres', '-qtA', '-c', sql])).trim();

  async function untilReady(cauldron: Cauldron): Promise<void> {
    const end = performance.now() + 120_000;
    while (await docker(cauldron, ['exec', 'db', 'pg_isready', '-q', '-h', 'localhost']).then(() => false, () => true)) {
      if (performance.now() > end) throw new Error(`Postgres does not answer:\n${await docker(cauldron, ['logs', '--tail', '20', 'db'])}`);
      await sleep(300);
    }
  }

  return {
    name: 'postgres',

    async prepare(cauldron) {
      await keep(cauldron, 'db', ['-v', 'db:/var/lib/postgresql/data', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust'], 'postgres:17-alpine');
      await untilReady(cauldron);
      await query(cauldron, TABLE);
    },

    async work(cauldron, _random, note) {
      const problem = await follow(cauldron, 'db', ['sh', '-c', INSERT, 'insert', `${confirmed.version}`], (line) => {
        if (!/^\d+$/.test(line)) return;
        confirmed = { version: Number(line), at: performance.now() };
        note();
      });
      if (problem.includes('ERROR')) throw new Error(problem);
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      await docker(cauldron, ['start', 'db']);
      try {
        await untilReady(cauldron);
        const [count, last, wrong] = (await query(cauldron, `select count(*), coalesce(max(id), 0), count(*) filter (where text <> ${TEXT}) from rows`)).split('|').map(Number);
        if (last! < confirmed.version) found.push({ kind: 'lost', wasSafe: true, age: end - confirmed.at, text: `The last row in Postgres is ${last}, and ${confirmed.version} was confirmed` });
        if (count !== last || wrong) found.push({ kind: 'damaged', wasSafe: true, text: `Postgres has ${count} rows, the last one is ${last}, and ${wrong} are wrong` });
        await docker(cauldron, ['exec', 'db', 'pg_amcheck', '-h', 'localhost', '-U', 'postgres', '-d', 'postgres', '--install-missing', '--heapallindexed']);
        confirmed = { version: last!, at: -Infinity };
      } catch (error) {
        found.push({ kind: 'damaged', wasSafe: true, text: `Postgres: ${(error as Error).message}` });
      }
      return found;
    },
  };
}
