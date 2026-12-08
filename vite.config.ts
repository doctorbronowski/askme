import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  // Production is served from hoffmanits.com/askme; dev stays at the root.
  base: command === 'build' ? '/askme/' : '/',
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    allowedHosts: ['hypori.local.com'],
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3001',
        changeOrigin: false,
        configure(proxy) {
          proxy.on('proxyReq', proxyRequest => {
            proxyRequest.removeHeader('x-forwarded-for')
          })
        },
      },
    },
  },
}))
