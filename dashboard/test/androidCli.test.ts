import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AndroidCliStatusView } from '@lionscope/protocol/wire';
import { loadCli } from '../src/lib/androidCli.ts';
import { createStore } from '../src/lib/store.ts';

const ready: AndroidCliStatusView = {
  installed: true,
  source: 'path',
  path: null,
  version: '1.1',
  probedAt: '2026-01-01T00:00:00Z',
  hints: [],
  capabilities: {
    deltaInstall: true,
    annotatedScreenshot: false,
    screenResolve: false,
    systemtrace: false,
    systemtracePrepare: false,
    composeTracing: false,
    heapdump: false,
    analyze: false,
    profilerSession: false,
    experimental: { leakcanary: false },
  },
};
afterEach(() => vi.unstubAllGlobals());
describe('Android CLI status in the shell', () => {
  it('preserves a newer queued broadcast over a late bootstrap response', async () => {
    const store = createStore(() => () => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ androidCli: { ...ready, installed: false } })),
    );
    const pending = loadCli(store);
    store.dispatch({ kind: 'server', msg: { type: 'androidCli', androidCli: ready } });
    await pending;
    store.flush();
    expect(store.getState().androidCli).toEqual(ready);
  });
  it('keeps the confirmed capabilities when a refresh cannot be read', async () => {
    const store = createStore(() => () => {});
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ androidCli: ready }))
        .mockResolvedValueOnce(Response.json({ ok: false })),
    );
    await loadCli(store);
    store.flush();
    await expect(loadCli(store, true)).rejects.toThrow('Invalid CLI status');
    expect(store.getState().androidCli).toEqual(ready);
  });
});
