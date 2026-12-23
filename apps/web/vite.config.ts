import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import tailwindcss from '@tailwindcss/vite';

const apiProxyTarget =
  process.env.BOTS_API_PROXY_TARGET?.trim() || 'http://127.0.0.1:3000';
const wsProxyTarget = apiProxyTarget
  .replace(/^http:/i, 'ws:')
  .replace(/^https:/i, 'wss:');

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
      '/healthz': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
      '/ws': {
        target: wsProxyTarget,
        ws: true,
      },
    },
  },
});
