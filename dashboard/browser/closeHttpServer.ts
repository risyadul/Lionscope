import type { Server } from 'node:http';

/**
 * Closes a test HTTP server without waiting for Chromium's keep-alive or preconnect sockets
 * to time out. Stops accepting new connections first, then tears down remaining HTTP sockets.
 */
export function closeHttpServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
        reject(error);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}
