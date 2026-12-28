import { Hono } from 'hono'
import { logger } from 'hono/logger'
import type { Sql } from 'postgres'
import * as z from 'zod'
import { config } from './config.ts'
import { tasks } from './tasks.ts'

export function createApp(sql: Sql) {
  const app = new Hono().basePath('/api')

  // Compose asks this all the time, so it comes before the logger.
  app.get('/health', async c => {
    await sql`select 1`
    return c.json({ status: 'ok' })
  })

  if (config.LOG_LEVEL !== 'error') app.use(logger())
  app.route('/tasks', tasks(sql))

  app.notFound(c => c.json({ error: 'Not found' }, 404))
  app.onError((error, c) => {
    if (error instanceof z.ZodError) return c.json({ error: z.prettifyError(error) }, 400)
    if (error instanceof SyntaxError) return c.json({ error: 'The body has to be JSON' }, 400)
    console.error(error)
    return c.json({ error: 'Something went wrong' }, 500)
  })

  return app
}
