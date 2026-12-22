import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { resolveUiTestPort } from './testPort.ts';

/** Serves the standalone Reports fixture HTML on `/?scenario=reports*` without importing Profiler CSS. */
function routeReportsFixture(): Plugin {
  return {
    name: 'lionscope-route-reports-fixture',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url) {
          const url = new URL(req.url, 'http://127.0.0.1');
          const scenario = url.searchParams.get('scenario');
          if (
            (url.pathname === '/' || url.pathname === '/index.html') &&
            (scenario === 'reports' || scenario === 'reports-kit')
          ) {
            req.url = `/reports.html${url.search}`;
          }
        }
        next();
      });
    },
  };
}

/** Separate from the application dev server: fixtures never proxy to a Lionscope server or device. */
export default defineConfig({
  root: fileURLToPath(new URL('./fixture/', import.meta.url)),
  plugins: [routeReportsFixture(), react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: resolveUiTestPort(),
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL('../../', import.meta.url))] },
  },
});
