import { WebSocketServer } from 'ws';
import type { ServerResponse } from 'node:http';
const liveSockets = new WeakMap<Server, WebSocketServer>();
export function attachLiveFixture(server: Server) {
  const sockets = new WebSocketServer({ server, path: '/ws' });
  liveSockets.set(server, sockets);
  return sockets;
}
export function serveStatus(pathname: string, res: ServerResponse) {
  if (pathname !== '/api/status') return false;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ androidCli: { installed: false, capabilities: {}, hints: [] } }));
  return true;
}
import type { Server } from 'node:http';

/**
 * Closes a test HTTP server without waiting for Chromium's keep-alive or preconnect sockets
 * to time out. Stops accepting new connections first, then tears down remaining HTTP sockets.
 */
export function closeHttpServer(server: Server): Promise<void> {
  const sockets = liveSockets.get(server);
  if (sockets) {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    liveSockets.delete(server);
  }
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
