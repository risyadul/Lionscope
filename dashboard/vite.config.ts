import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Mirrors WS_PATH / DEFAULT_DASHBOARD_PORT from @lionscope/protocol/wire. The protocol package ships
// TypeScript source, which the config loader can't import under plain Node.
const WS_PATH = '/ws';
const SERVER_PORT = 8701;

/**
 * Dev server only: `/reports` serves the Reports entry (`reports.html`) like the Lionscope server does, instead of
 * Vite's SPA fallback to the Profiler's `index.html`, so the top bar's Reports link works under `npm run dev`.
 */
function reportsDevRoute(): Plugin {
  return {
    name: 'lionscope-reports-dev-route',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const url = req.url ?? '';
        if (url === '/reports' || url.startsWith('/reports?'))
          req.url = `/reports.html${url.slice('/reports'.length)}`;
        next();
      });
    },
  };
}

export default defineConfig(() => {
  // Pass 1 (Profiler) runs without the Tailwind plugin so its CSS/JS output stays byte-identical.
  const includeTailwind = process.env.LIONSCOPE_BUILD_PASS !== 'profiler';
  return {
    plugins: [react(), ...(includeTailwind ? [tailwindcss()] : []), reportsDevRoute()],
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
    },
  };
});
