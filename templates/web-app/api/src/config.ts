import { existsSync } from 'node:fs'
import * as z from 'zod'

const file = new URL('../../.env', import.meta.url)
if (existsSync(file)) process.loadEnvFile(file)

// These come from the Compose files and from .env. The API does not start without the ones that have
// no default, and says which one is missing.
const Environment = z.object({
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().default(3000),
  LOG_LEVEL: z.enum(['error', 'info', 'debug']).default('info'),
})

export const config = Environment.parse(process.env)
