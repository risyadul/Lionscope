import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { rawRequest } from './helpers/net.ts';
import {
  createReportsHttpHarness,
  makeHeader,
  makeSession,
  sendBodyRequest,
  sendChunkedOversize,
  sendSlowTimedOutBody,
  writeSession,
} from './helpers/reportsHttpHarness.ts';

describe('Lionscope /api/reports HTTP API security and validation', () => {
  const harness = createReportsHttpHarness();

  afterEach(async () => {
    await harness.cleanup();
  });

  it('rejects non-loopback Hosts, foreign Origins, cross-site fetches, missing mutation header, and path-traversal ids', async () => {
    const { port, reportsDir } = await harness.startServer();
    const session = makeSession({ header: makeHeader({ id: 'ses_guard_01' }) });
    writeSession(reportsDir, session);

    // Host / Origin / Sec-Fetch-Site rejections.
    for (const host of [
      'evil.example',
      `evil.example:${port}`,
      `localhost.evil.example:${port}`,
      `localhost:${port + 1}`,
    ]) {
      expect((await rawRequest(port, '/api/reports/sessions', 'GET', { Host: host })).status).toBe(403);
    }
    for (const origin of ['https://evil.example', 'http://localhost:5173', `http://127.0.0.1:${port + 1}`]) {
      expect(
        (
          await rawRequest(port, '/api/reports/sessions', 'GET', {
            Host: `127.0.0.1:${port}`,
            Origin: origin,
          })
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await rawRequest(port, '/api/reports/sessions', 'GET', {
          Host: `127.0.0.1:${port}`,
          'Sec-Fetch-Site': 'cross-site',
        })
      ).status,
    ).toBe(403);

    // Allowed loopback origins succeed.
    for (const [host, origin] of [
      [`localhost:${port}`, `http://localhost:${port}`],
      [`127.0.0.1:${port}`, `http://127.0.0.1:${port}`],
      [`[::1]:${port}`, `http://[::1]:${port}`],
    ] as const) {
      expect(
        (await rawRequest(port, '/api/reports/sessions', 'GET', { Host: host, Origin: origin })).status,
      ).toBe(200);
    }

    // Missing or wrong X-Lionscope-Report mutation header -> 403 on every mutation.
    const noHeader = { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' };
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_guard_01', 'PATCH', noHeader, '{"kept":true}'))
        .status,
    ).toBe(403);
    expect(
      (await rawRequest(port, '/api/reports/sessions/ses_guard_01', 'DELETE', { Host: `127.0.0.1:${port}` }))
        .status,
    ).toBe(403);
    expect(
      (
        await rawRequest(port, '/api/reports/sessions/ses_guard_01/export', 'POST', {
          Host: `127.0.0.1:${port}`,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          { ...noHeader, 'X-Lionscope-Report': '0' },
          '{}',
        )
      ).status,
    ).toBe(403);

    // Path-traversal and malformed ids -> 400 (or 404 when WHATWG URL normalizes %2e%2e before routing) across all :id routes.
    const mutationHeaders = { Host: `127.0.0.1:${port}`, 'X-Lionscope-Report': '1' };
    for (const badId of [
      '..%2fetc%2fpasswd',
      'ses_1%2f..%2fx',
      'ses_1%5cx',
      'ses_1%00',
      '...',
      'UPPER',
      '%E0%A4%A',
    ]) {
      expect((await rawRequest(port, `/api/reports/sessions/${badId}`)).status).toBe(400);
      expect((await rawRequest(port, `/api/reports/sessions/${badId}/visits/1/detail`)).status).toBe(400);
      expect(
        (
          await sendBodyRequest(
            port,
            `/api/reports/sessions/${badId}`,
            'PATCH',
            { ...mutationHeaders, 'Content-Type': 'application/json' },
            '{"kept":true}',
          )
        ).status,
      ).toBe(400);
      expect(
        (await rawRequest(port, `/api/reports/sessions/${badId}`, 'DELETE', mutationHeaders)).status,
      ).toBe(400);
      expect(
        (await rawRequest(port, `/api/reports/sessions/${badId}/export`, 'POST', mutationHeaders)).status,
      ).toBe(400);
    }
    expect((await rawRequest(port, '/api/reports/sessions/%2e%2e')).status).toBe(404);
    expect((await rawRequest(port, '/api/reports/sessions/%2e%2e', 'DELETE', mutationHeaders)).status).toBe(
      404,
    );
    expect(
      (await rawRequest(port, '/api/reports/sessions/%2e%2e/export', 'POST', mutationHeaders)).status,
    ).toBe(404);

    // Wrong HTTP methods -> 405 with Allow, unknown subpath -> 404.
    const listPost = await rawRequest(port, '/api/reports/sessions', 'POST', mutationHeaders);
    expect(listPost.status).toBe(405);
    expect(listPost.headers.allow).toBe('GET, HEAD');
    expect((await rawRequest(port, '/api/reports/sessions/ses_guard_01/export', 'GET')).status).toBe(405);
    const detailPost = await rawRequest(
      port,
      '/api/reports/sessions/ses_guard_01/visits/1/detail',
      'POST',
      mutationHeaders,
    );
    expect(detailPost.status).toBe(405);
    expect(detailPost.headers.allow).toBe('GET, HEAD');
    const importGet = await rawRequest(port, '/api/reports/import', 'GET');
    expect(importGet.status).toBe(405);
    expect(importGet.headers.allow).toBe('POST');
    expect((await rawRequest(port, '/api/reports/unknown')).status).toBe(404);
  });

  it('rejects malformed, wrong-Content-Type, oversized, timed-out, and quota-exceeded imports cleanly', async () => {
    const { port, reportsDir } = await harness.startServer({
      maxStoredSessions: 2,
      reportsBodyTimeoutMs: 60,
    });
    const mutHeaders = {
      Host: `127.0.0.1:${port}`,
      'Content-Type': 'application/json',
      'X-Lionscope-Report': '1',
    };

    const k1 = makeSession({ header: makeHeader({ id: 'ses_kept_a', kept: true }) });
    writeSession(reportsDir, k1);
    const baselineFiles = readdirSync(reportsDir).sort();

    // PATCH validation errors (415, 400, 422, 413 + Connection: close).
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/sessions/ses_kept_a',
          'PATCH',
          { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain', 'X-Lionscope-Report': '1' },
          '{"kept":true}',
        )
      ).status,
    ).toBe(415);
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, '')).status,
    ).toBe(400);
    expect(
      (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, '{bad')).status,
    ).toBe(400);
    for (const invalidPatch of ['{}', '{"title":"   "}', JSON.stringify({ title: 'bad\u0007name' })]) {
      expect(
        (await sendBodyRequest(port, '/api/reports/sessions/ses_kept_a', 'PATCH', mutHeaders, invalidPatch))
          .status,
      ).toBe(422);
    }
    const patchTooBig = await sendBodyRequest(
      port,
      '/api/reports/sessions/ses_kept_a',
      'PATCH',
      mutHeaders,
      JSON.stringify({ title: 'a'.repeat(70 * 1024) }),
      true,
    );
    expect(patchTooBig.status).toBe(413);
    expect(patchTooBig.headers.connection).toBe('close');

    // Wrong Content-Type -> 415.
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          { Host: `127.0.0.1:${port}`, 'Content-Type': 'text/plain', 'X-Lionscope-Report': '1' },
          '{}',
        )
      ).status,
    ).toBe(415);

    // Empty body / malformed JSON -> 400; invalid schema / unmasked SQL -> 422.
    expect((await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, '')).status).toBe(400);
    expect((await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, '{bad')).status).toBe(400);
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          mutHeaders,
          JSON.stringify({ header: {}, bad: 1 }),
        )
      ).status,
    ).toBe(422);

    const unmaskedSqlSession = makeSession({
      header: makeHeader({ id: 'ses_sql_leak', privacy: { storageRead: false, networkBodies: false } }),
      details: [
        {
          ...makeSession().details[0]!,
          labels: ['SELECT * FROM users'],
        },
      ],
    });
    expect(
      (
        await sendBodyRequest(
          port,
          '/api/reports/import',
          'POST',
          mutHeaders,
          JSON.stringify(unmaskedSqlSession),
        )
      ).status,
    ).toBe(422);

    // Declared Content-Length > 8 MiB -> 413 + Connection: close.
    const declaredBig = await sendBodyRequest(
      port,
      '/api/reports/import',
      'POST',
      { ...mutHeaders, 'Content-Length': String(9 * 1024 * 1024) },
      '{}',
      true,
    );
    expect(declaredBig.status).toBe(413);
    expect(declaredBig.headers.connection).toBe('close');

    // Streaming chunked > 8 MiB -> 413 + Connection: close (or mid-stream ECONNRESET/EPIPE after server closes).
    const streamedBig = await sendChunkedOversize(port, '/api/reports/import', mutHeaders);
    if (streamedBig.kind === 'response') {
      expect(streamedBig.response.status).toBe(413);
      expect(streamedBig.response.headers.connection).toBe('close');
    } else {
      expect(['ECONNRESET', 'EPIPE']).toContain(streamedBig.code);
    }

    // Slow/abandoned request body -> 408 timeout.
    const timedOut = await sendSlowTimedOutBody(port, '/api/reports/import', mutHeaders);
    expect(timedOut.status).toBe(408);

    // Rejected imports leave zero stray .tmp or partial session files behind.
    expect(readdirSync(reportsDir).sort()).toEqual(baselineFiles);

    // Store filled with kept sessions -> 409 quota_exceeded on import.
    const k2 = makeSession({ header: makeHeader({ id: 'ses_kept_b', kept: true }) });
    writeSession(reportsDir, k2);
    const validRaw = JSON.stringify(makeSession({ header: makeHeader({ id: 'ses_to_import' }) }));
    const quotaRes = await sendBodyRequest(port, '/api/reports/import', 'POST', mutHeaders, validRaw);
    expect(quotaRes.status).toBe(409);
  });
});
