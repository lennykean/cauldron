import { Hono } from 'hono'
import type { Sql } from 'postgres'
import * as z from 'zod'

export interface Task {
  id: number
  title: string
  done: boolean
}

const title = z.string().trim().min(1).max(200)
const NewTask = z.strictObject({ title })
const Changes = z
  .strictObject({ title, done: z.boolean() })
  .partial()
  .refine(changes => Object.keys(changes).length > 0, 'Nothing to change')

export type NewTask = z.infer<typeof NewTask>
export type Changes = z.infer<typeof Changes>

export function tasks(sql: Sql) {
  const routes = new Hono()

  routes.get('/', async c => {
    return c.json(await sql<Task[]>`select id, title, done from tasks order by id`)
  })

  routes.post('/', async c => {
    const task = NewTask.parse(await c.req.json())
    const [created] = await sql<[Task]>`insert into tasks ${sql(task)} returning id, title, done`
    return c.json(created, 201)
  })

  routes.patch('/:id{\\d+}', async c => {
    const id = Number(c.req.param('id'))
    const changes = Changes.parse(await c.req.json())
    const [changed] = await sql<Task[]>`update tasks set ${sql(changes)} where id = ${id} returning id, title, done`
    return changed ? c.json(changed) : c.notFound()
  })

  routes.delete('/:id{\\d+}', async c => {
    const id = Number(c.req.param('id'))
    await sql`delete from tasks where id = ${id}`
    return c.body(null, 204)
  })

  return routes
}
