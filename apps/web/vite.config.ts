import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  root: import.meta.dirname,
  resolve: {
    alias: {
      '@daily-reader/contract': path.resolve(import.meta.dirname, '../../packages/contract/src/index.ts'),
    },
  },
  server: {
    port: 5176,
    proxy: {
      '/v1': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
});
