import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Mirrors WS_PATH / DEFAULT_DASHBOARD_PORT from @lionscope/protocol/wire. The protocol package ships
// TypeScript source, which the config loader can't import under plain Node.
const WS_PATH = '/ws';
const SERVER_PORT = 8701;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      // Origin is forwarded unchanged (no changeOrigin): the server allowlists the Vite dev origin.
      [WS_PATH]: { target: `ws://127.0.0.1:${SERVER_PORT}`, ws: true },
      // Layout Inspector screenshots (0.5.0).
      '/inspector': { target: `http://127.0.0.1:${SERVER_PORT}` },
      // Settings checks the upstream Host/port and the forwarded Vite Origin independently.
      '/api/status': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/permissions': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/app-setup': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/notifications': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/analyze': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      // Performance captures and redacted crash reports also guard the upstream Host and port.
      '/api/system-trace': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/heap-dumps': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      '/api/crashes': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      // Per-screen visit summaries and keyset-paged span timelines (ADR 0005).
      '/api/screens': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
      // Reports HTTP API in the shared shell (ADR 0007).
      '/api/reports': { target: `http://127.0.0.1:${SERVER_PORT}`, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Fonts ship as files, never data: URIs, so the server CSP can stay at font-src 'self'.
    assetsInlineLimit: 0,
  },
});
