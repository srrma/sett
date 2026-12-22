import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    // In development the interface runs on Vite and the API on core.
    proxy: {
      // `ws: true` is what carries the live log socket through Vite in dev.
      '/api': { target: 'http://localhost:8080', ws: true },
    },
  },
});
