import postgres, { type Options } from 'postgres'
import { config } from './config.ts'

const print = (_: number, query: string, parameters: unknown[]) => console.log(query, parameters)

export function connect(options?: Options) {
  return postgres(config.DATABASE_URL, {
    // `created_at` in the database is `createdAt` in the code.
    transform: postgres.camel,
    debug: config.LOG_LEVEL === 'debug' && print,
    // Such as "relation already exists, skipping". Problems are errors.
    onnotice: () => {},
    ...options,
  })
}
