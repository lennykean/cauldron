import type { Changes, NewTask, Task } from 'api/tasks'

export const listTasks = () => request<Task[]>('GET', '/tasks')
export const createTask = (task: NewTask) => request<Task>('POST', '/tasks', task)
export const changeTask = (id: number, changes: Changes) => request<Task>('PATCH', `/tasks/${id}`, changes)
export const deleteTask = (id: number) => request<void>('DELETE', `/tasks/${id}`)

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`${method} ${path} failed with ${response.status}: ${await response.text()}`)
  return response.status === 204 ? (undefined as T) : response.json()
}
