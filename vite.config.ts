import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    allowedHosts: ['hypori.local.com'],
    proxy: {
      '/api': 'http://localhost:3001',
    },
  },
})
