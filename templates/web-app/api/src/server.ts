import { serve } from '@hono/node-server'
import { createApp } from './app.ts'
import { config } from './config.ts'
import { connect } from './database.ts'

const sql = connect()

const server = serve({ fetch: createApp(sql).fetch, port: config.PORT }, ({ port }) => {
  console.log(`The API listens on port ${port}`)
})

// Docker stops containers with this signal. Requests that have begun can still end.
process.once('SIGTERM', () => {
  server.close(() => sql.end())
})
