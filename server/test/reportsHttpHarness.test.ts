import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sendBodyRequest, sendSlowTimedOutBody } from './helpers/reportsHttpHarness.ts';

// A broken server must fail these helpers quickly; before the fix they hung until the test timed out.
const FAST_FAIL_MS = 3_000;
const HEADERS = { Host: '127.0.0.1', 'Content-Type': 'application/json' };

const servers: Array<{ close: (cb: () => void) => unknown }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((done) => server.close(done))));
});

/** A TCP server that drops every connection once the request starts arriving, without answering. */
async function startDroppingServer(drop: (socket: Socket) => void): Promise<number> {
  const server: Server = createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', () => drop(socket));
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  return (server.address() as AddressInfo).port;
}

const reset = (socket: Socket) => socket.resetAndDestroy();
const hangUp = (socket: Socket) => socket.end();

describe('Reports HTTP test harness', () => {
  it.each([
    ['reset', reset],
    ['closed', hangUp],
  ])(
    'sendBodyRequest with ignoreWriteReset rejects when the connection is %s without a response',
    async (_name, drop) => {
      const port = await startDroppingServer(drop);
      await expect(
        sendBodyRequest(port, '/api/reports/import', 'POST', HEADERS, '{"header":{}}', true),
      ).rejects.toThrow(/closed before a response/);
    },
    FAST_FAIL_MS,
  );

  it.each([
    ['reset', reset],
    ['closed', hangUp],
  ])(
    'sendSlowTimedOutBody rejects when the connection is %s without a response',
    async (_name, drop) => {
      const port = await startDroppingServer(drop);
      await expect(sendSlowTimedOutBody(port, '/api/reports/import', HEADERS)).rejects.toThrow(
        /closed before a response/,
      );
    },
    FAST_FAIL_MS,
  );

  it(
    'sendBodyRequest with ignoreWriteReset still returns an answer sent before the body is read',
    async () => {
      const server = createHttpServer((_req, res) => {
        res.writeHead(413, { Connection: 'close', 'Content-Type': 'application/json' });
        res.end('{"error":"too large"}');
      });
      servers.push(server);
      await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
      const { port } = server.address() as AddressInfo;

      const response = await sendBodyRequest(
        port,
        '/api/reports/import',
        'POST',
        HEADERS,
        'x'.repeat(1024),
        true,
      );
      expect(response.status).toBe(413);
    },
    FAST_FAIL_MS,
  );
});
