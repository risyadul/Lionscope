import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RecordedSessionStore } from '../src/reports/sessionStore.ts';
import { makeHeader, makeSession } from './helpers/reportsHttpHarness.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-store-import-'));
  dirs.push(dir);
  return dir;
}

describe('RecordedSessionStore import hardening', () => {
  it('re-redacts header free text (title, version name, SDK version, device model) on import', async () => {
    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir });
    const base = makeHeader();
    const crafted = makeSession({
      header: makeHeader({
        id: 'ses_header_secrets',
        title: 'Run https://api.example.com/v1/users/42?token=TITLE_SECRET',
        app: {
          ...base.app,
          versionName: '2.4.0 password=VERSION_SECRET',
          sdkVersion: 'Bearer SDK_SECRET',
        },
        device: { ...base.device, model: 'Pixel api_key=MODEL_SECRET' },
      }),
    });

    const imported = await store.importSession(JSON.stringify(crafted));
    const header = imported.session.header;
    const onDisk = [
      readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8'),
      readFileSync(path.join(dir, `${imported.item.id}.meta.json`), 'utf8'),
      (await store.exportSession(imported.item.id)).rawJson,
      JSON.stringify((await store.list())[0]),
    ].join('\n');

    for (const secret of ['TITLE_SECRET', 'VERSION_SECRET', 'SDK_SECRET', 'MODEL_SECRET']) {
      expect(onDisk).not.toContain(secret);
    }
    expect(header.title).toMatch(/^Run /);
    expect(header.app.versionName).toMatch(/^2\.4\.0 password=/);
    expect(header.app.sdkVersion).toMatch(/^Bearer /);
    expect(header.device.model).toMatch(/^Pixel api_key=/);
    // Ordinary header text passes through unchanged.
    const plain = await store.importSession(JSON.stringify(makeSession()));
    expect(plain.session.header.title).toBe(makeHeader().title);
    expect(plain.session.header.app).toEqual(makeHeader().app);
    expect(plain.session.header.device).toEqual(makeHeader().device);
  });
});
