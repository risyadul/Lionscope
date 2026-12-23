import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { resolveUiTestPort } from './testPort.ts';

/** Separate from the application dev server: fixtures never proxy to a Lionscope server or device. */
export default defineConfig({
  root: fileURLToPath(new URL('./fixture/', import.meta.url)),
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: resolveUiTestPort(),
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL('../../', import.meta.url))] },
  },
});
