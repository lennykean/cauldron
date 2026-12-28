import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    // Also reachable from outside of the container.
    host: true,
    strictPort: true,
  },
})
