import type { Changes, Task } from 'api/tasks'
import { useCallback, useEffect, useState } from 'react'
import * as api from './api.ts'

/** The tasks on the server, and what one can do with them. */
export function useTasks() {
  const [tasks, setTasks] = useState<Task[]>()
  const [problem, setProblem] = useState<string>()

  /** Waits for a change, and then shows what the server has. */
  const refresh = useCallback(async (change?: Promise<unknown>) => {
    try {
      await change
      setTasks(await api.listTasks())
      setProblem(undefined)
    } catch (error) {
      setProblem((error as Error).message)
    }
  }, [])

  const isLoaded = tasks !== undefined
  useEffect(() => {
    if (isLoaded) return
    refresh()
    // Until it works, because the API can start after the front end.
    const timer = setInterval(refresh, 1000)
    return () => clearInterval(timer)
  }, [isLoaded, refresh])

  return {
    tasks,
    problem,
    add(title: string) {
      refresh(api.createTask({ title }))
    },
    change(id: number, changes: Changes) {
      refresh(api.changeTask(id, changes))
    },
    remove(id: number) {
      refresh(api.deleteTask(id))
    },
  }
}
