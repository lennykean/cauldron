import { randomUUID } from 'node:crypto'
import { connect } from '../src/database.ts'
import { migrate } from '../src/migrate.ts'

/** A schema of its own in the database, so that tests never touch the data of the app. */
export async function emptyDatabase() {
  const schema = `test_${randomUUID().slice(0, 8)}`
  const sql = connect({ connection: { search_path: schema } })
  await sql`create schema ${sql(schema)}`
  await migrate(sql)

  return {
    sql,
    async drop() {
      await sql.unsafe(`drop schema ${schema} cascade`)
      await sql.end()
    },
  }
}
