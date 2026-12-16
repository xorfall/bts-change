import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';

// The window: built to dist/renderer and loaded with file:// (relative asset paths).
export default defineConfig({
  root: path.resolve(import.meta.dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  build: { outDir: path.resolve(import.meta.dirname, 'dist/renderer'), emptyOutDir: true, sourcemap: true, target: 'chrome140' },
  server: { port: 5173, strictPort: false },
});
