// @vitest-environment node
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { describe, expect, it } from 'vitest';
import { closeHttpServer } from '../browser/closeHttpServer.ts';

function openSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

describe('closeHttpServer', () => {
  it('closes promptly while a keep-alive request finishes after close starts', async () => {
    let responseStarted = false;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const server = createServer((_req, res) => {
      responseStarted = true;
      markStarted();
      setTimeout(() => res.end('ok'), 30).unref();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const client = await openSocket(port);
    try {
      client.write('GET /slow HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
      await started;
      expect(responseStarted).toBe(true);
      const start = performance.now();
      await closeHttpServer(server);
      expect(performance.now() - start).toBeLessThan(1_000);
    } finally {
      client.destroy();
    }
  });

  it('closes promptly with idle keep-alive and 0-byte preconnect sockets open', async () => {
    const server = createServer((_req, res) => {
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const keepAliveClient = await openSocket(port);
    const preconnectClient = await openSocket(port);
    try {
      const responseChunk = new Promise<void>((resolve) => keepAliveClient.once('data', () => resolve()));
      keepAliveClient.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n');
      await responseChunk;
      const start = performance.now();
      await closeHttpServer(server);
      expect(performance.now() - start).toBeLessThan(1_000);
    } finally {
      keepAliveClient.destroy();
      preconnectClient.destroy();
    }
  });

  it('is idempotent when called on an already-closed server', async () => {
    const server = createServer((_req, res) => {
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    await closeHttpServer(server);
    await expect(closeHttpServer(server)).resolves.toBeUndefined();
  });
});
