import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    // Also reachable from outside of the container.
    host: true,
    strictPort: true,
    proxy: { '/api': 'http://localhost:3000' },
  },
})
