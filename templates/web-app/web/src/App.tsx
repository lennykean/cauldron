import { useTasks } from './useTasks.ts'

export function App() {
  const { tasks, problem, add, change, remove } = useTasks()

  return (
    <main>
      <h1>Tasks</h1>
      <p>{tasks ? `${tasks.filter(task => !task.done).length} open` : 'Loading…'}</p>

      <form action={form => add(String(form.get('title')))}>
        <input name="title" aria-label="New task" placeholder="What needs to be done?" maxLength={200} required />
        <button>Add</button>
      </form>

      {problem && <p role="alert">{problem}</p>}

      <ul>
        {tasks?.map(task => (
          <li key={task.id}>
            <label>
              <input type="checkbox" checked={task.done} onChange={() => change(task.id, { done: !task.done })} />
              <span>{task.title}</span>
            </label>
            <button aria-label={`Delete "${task.title}"`} onClick={() => remove(task.id)}>
              &times;
            </button>
          </li>
        ))}
      </ul>
    </main>
  )
}
