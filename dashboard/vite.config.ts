import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Mirrors WS_PATH / DEFAULT_DASHBOARD_PORT from @lionscope/protocol/wire. The protocol package ships
// TypeScript source, which the config loader can't import under plain Node.
const WS_PATH = '/ws';
const SERVER_PORT = 8701;

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // Origin is forwarded unchanged (no changeOrigin): the server allowlists the Vite dev origin.
      [WS_PATH]: { target: `ws://127.0.0.1:${SERVER_PORT}`, ws: true },
      // Layout Inspector screenshots (0.5.0).
      '/inspector': { target: `http://127.0.0.1:${SERVER_PORT}` },
      // Settings checks the upstream Host/port and the forwarded Vite Origin independently.
      '/api/permissions': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      // Per-screen visit summaries and keyset-paged span timelines (ADR 0005).
      '/api/screens': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      // Standalone Reports HTTP API (ADR 0006).
      '/api/reports': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Fonts ship as files, never data: URIs, so the server CSP can stay at font-src 'self'.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        reports: fileURLToPath(new URL('./reports.html', import.meta.url)),
      },
    },
  },
});
