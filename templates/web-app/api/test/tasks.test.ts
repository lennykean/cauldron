import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createApp } from '../src/app.ts'
import type { Task } from '../src/tasks.ts'
import { emptyDatabase } from './database.ts'

const { sql, drop } = await emptyDatabase()
const app = createApp(sql)
after(drop)

/** Sends a request to the API, without a network. */
async function request<T>(method: string, path: string, body?: unknown) {
  const response = await app.request(`/api${path}`, { method, body: JSON.stringify(body) })
  return { status: response.status, body: (response.status === 204 ? undefined : await response.json()) as T }
}

const list = async () => (await request<Task[]>('GET', '/tasks')).body
const add = async (title: string) => (await request<Task>('POST', '/tasks', { title })).body

test('a new task is open, and in the list', async () => {
  const { status, body: task } = await request<Task>('POST', '/tasks', { title: ' Write the report ' })

  assert.equal(status, 201)
  assert.deepEqual(task, { id: task.id, title: 'Write the report', done: false })
  assert.deepEqual((await list()).at(-1), task)
})

test('a task needs a title', async () => {
  const before = await list()

  assert.equal((await request('POST', '/tasks', { title: ' ' })).status, 400)
  assert.equal((await request('POST', '/tasks', {})).status, 400)
  assert.deepEqual(await list(), before)
})

test('changes one thing, and leaves the rest', async () => {
  const task = await add('Call the bank')

  const { body } = await request<Task>('PATCH', `/tasks/${task.id}`, { done: true })

  assert.deepEqual(body, { ...task, done: true })
})

test('a deleted task is gone', async () => {
  const task = await add('Water the plants')

  assert.equal((await request('DELETE', `/tasks/${task.id}`)).status, 204)
  assert.equal((await request('PATCH', `/tasks/${task.id}`, { done: true })).status, 404)
  assert.ok(!(await list()).some(({ id }) => id === task.id))
})
