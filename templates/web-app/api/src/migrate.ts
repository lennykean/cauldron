import { readdir } from 'node:fs/promises'
import type { Sql } from 'postgres'
import { connect } from './database.ts'

const folder = new URL('../migrations/', import.meta.url)

/**
 * Runs the files in migrations/ that this database has not seen yet, in the order of their names, and
 * returns these names. If one fails, the database stays as it was.
 */
export function migrate(sql: Sql) {
  return sql.begin(async sql => {
    // If several start at the same time, the others wait here.
    await sql`select pg_advisory_xact_lock(1)`
    await sql`create table if not exists migrations (name text primary key, applied_at timestamptz not null default now())`
    const applied = await sql<{ name: string }[]>`select name from migrations`

    const files = (await readdir(folder)).sort()
    const missing = files.filter(file => !applied.some(({ name }) => name === file))
    for (const name of missing) {
      await sql.file(new URL(name, folder))
      await sql`insert into migrations ${sql({ name })}`
    }
    return missing
  })
}

if (import.meta.main) {
  await using sql = connect()
  const names = await migrate(sql)
  console.log(names.length ? `Applied ${names.join(', ')}` : 'The database is up to date')
}
