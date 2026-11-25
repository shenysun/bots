import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: resolve(ROOT_DIR, 'src/renderer'),
  base: './',
  plugins: [vue(), tailwindcss()],
  build: {
    outDir: resolve(ROOT_DIR, 'dist/renderer'),
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5174,
  },
});
