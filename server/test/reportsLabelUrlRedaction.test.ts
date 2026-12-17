import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_PERMISSIONS, DEFAULT_SDK_OPTIONS, type ClockAnchor } from '@lionscope/protocol';
import {
  DB_LABEL_URL_PLACEHOLDER,
  type RecordedDetailRecord,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { buildDetailRecord } from '../src/reports/detailBuilder.ts';
import { SessionRecorder, type RecorderSessionSource } from '../src/reports/sessionRecorder.ts';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';
import { ClockAnchorMapper } from '../src/store/clockAnchor.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import { SessionStore } from '../src/store/sessionStore.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';
import { makeHeader, makeSession } from './helpers/reportsHttpHarness.ts';

/**
 * ADR 0006: URLs in recorded labels are redacted before truncation. Library and other labels keep a host and
 * id-templated path; database span labels (while Storage read is on: the permission only decides SQL masking) have
 * every URL replaced whole with `{url}`, when recording, importing and exporting.
 */

const LINK_URL = 'https://example.test/users/424242?name=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT';
const DB_LABEL = `SELECT * FROM items WHERE link = '${LINK_URL}'`;
const DB_LABEL_REDACTED = "SELECT * FROM items WHERE link = '{url}";
const LIB = 'https://sdk.example.test/lib/424242?key=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT';
const LIB_REDACTED = 'sdk.example.test/lib/{id}';
const LEAKS = ['SYNTHETIC_QUERY', 'SYNTHETIC_FRAGMENT', '424242'];

/** Every database-label URL probe from the Reports R9 reviews, with its stored form (Storage read on). */
const DB_LABEL_URL_CASES = JSON.parse(
  readFileSync(new URL('../../protocol/fixtures/db-label-urls.json', import.meta.url), 'utf8'),
) as Array<{ sql: string; stored: string }>;
/** Parts of the probe URLs (userinfo, hosts, path ids, query values, fragments) that must never be stored. */
const DB_LABEL_URL_LEAKS =
  /demo|pw@|user:|PASS|PA\u200bSS|prefix|suffix|example\.(?:test|com)|internal\.test|other\.test|localhost|2001:db8|a\.test|☃|424242|123|456|４２|%34|SYNTHETIC|QUERYVAL|FRAGVAL|PRIVATE_VALUE|VISIBLE|fragment|#f|\?x=|\?name=|\?next=|York|customer/;
/** Control and format characters (line breaks, U+200B…), which an import's validator refuses in labels. */
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

const PKG = 'com.example.harbor';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function expectNoLeaks(text: string): void {
  for (const leak of LEAKS) expect(text).not.toContain(leak);
}

/** Checks the database labels of a stored detail record or export against the fixture. */
function expectDbLabelsRedacted(labels: readonly string[], cases: ReadonlyArray<{ stored: string }>): void {
  expect(labels).toEqual(expect.arrayContaining(cases.map((c) => c.stored)));
  for (const label of labels) {
    expect(label).not.toContain('://');
    expect(label).not.toMatch(DB_LABEL_URL_LEAKS);
  }
}

function detailOfJsonl(jsonl: string): RecordedDetailRecord {
  const line = jsonl.split('\n').find((candidate) => candidate.includes('"type":"detail"'));
  expect(line).toBeDefined();
  return JSON.parse(line!) as RecordedDetailRecord;
}

const visit: ScreenVisitRecord = {
  id: 1,
  sdkVisitId: 1,
  linkId: 1,
  screen: { kind: 'activity', className: `${PKG}.OrdersActivity`, name: 'Orders' },
  start: 1000,
  end: 4000,
  startMonoNs: '1000000000',
  endMonoNs: '4000000000',
  approximate: false,
};

function storedSpan(partial: Partial<StoredSpan> & Pick<StoredSpan, 'seqId' | 'id' | 'kind'>): StoredSpan {
  return {
    name: 'op',
    visitId: 1,
    visitAttribution: 'causal',
    carriedOver: false,
    confidence: 'measured',
    thread: 'main',
    startNs: '1000000000',
    durNs: '180000000',
    ts: 1000,
    endTs: 1180,
    durationMs: 180,
    approximate: false,
    linkId: 1,
    ...partial,
  };
}

/** Records one visit whose database spans carry `names` through the real SessionRecorder (Storage read on). */
async function recordDbSpans(dir: string, names: readonly string[]): Promise<string> {
  let clock = 1_765_620_000_000;
  const now = () => clock;
  const store = new SessionStore({ windowMs: 10 * 60 * 1000, emit: () => undefined, now, packageName: PKG });
  const mapper = new ClockAnchorMapper(() => 0);
  const startedAt = clock;
  const anchorAt = (wallMs: number): ClockAnchor => {
    const anchor = { monoNs: (1_000_000_000n + BigInt(wallMs - startedAt) * 1_000_000n).toString(), wallMs };
    mapper.update(anchor);
    return anchor;
  };
  anchorAt(startedAt);
  const source: RecorderSessionSource = {
    packageName: PKG,
    startedAt,
    visits: store.visits,
    spans: store.spans,
    methodStats: store.methodStats,
    startups: store.startups,
    subscribeStream: (stream, listener) => store.subscribeStream(stream, listener),
    currentScreen: () => store.currentScreen(),
  };
  const recorder = new SessionRecorder({
    dir,
    now,
    permissions: () => ({ ...DEFAULT_PERMISSIONS, storageRead: true }),
    useBucketTimer: false,
    startupSettleMs: 0,
  });
  const id = recorder.startRecording(source, {
    app: {
      packageName: PKG,
      versionName: '1.0.0',
      versionCode: 1,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel_9a',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: { type: 'wifi', mocksActive: false },
  });
  expect(id).not.toBeNull();
  const anchor = anchorAt(clock);
  store.appendScreen(clock, visit.screen, { visit: 1, linkId: 1, monoNs: anchor.monoNs });
  store.spans.addBatch(
    1,
    {
      type: 'spans',
      seq: 1,
      anchor,
      dropped: 0,
      spans: names.map((name, index) => ({
        kind: 'db' as const,
        name,
        id: index + 1,
        visit: 1,
        thread: 'main' as const,
        startNs: anchor.monoNs,
        durNs: '40000000',
      })),
    },
    mapper,
  );
  clock += 200;
  store.closeScreen(clock, anchorAt(clock).monoNs);
  await recorder.stopRecording();
  return id!;
}

describe('URL redaction in database and library labels', () => {
  it.each([true, false])('redacts them when recording (Storage read %s)', (storageRead) => {
    const spans = [
      storedSpan({ seqId: 1, id: 10, kind: 'db', name: DB_LABEL }),
      storedSpan({ seqId: 2, id: 11, kind: 'custom', name: 'sync', lib: LIB }),
    ];
    const { detail } = buildDetailRecord(
      visit,
      'activity:x:Orders',
      'slowest',
      spans,
      null,
      storageRead,
      PKG,
    );

    expectNoLeaks(JSON.stringify(detail));
    expect(detail.libraries).toContain(LIB_REDACTED);
    expect(detail.labels).toContain(storageRead ? DB_LABEL_REDACTED : '[hidden: storage read disabled]');
  });

  it('redacts them on import, in the stored file and in the export (Storage read on)', async () => {
    const dir = makeTempDir('lionscope-label-urls-');
    const store = new RecordedSessionStore({ dir });
    const base = makeSession();
    const detail: RecordedDetailRecord = {
      ...base.details[0]!,
      labels: [DB_LABEL, 'sync'],
      libraries: [LIB],
      spans: [
        { ...base.details[0]!.spans[0]!, id: 1, kind: 'db', nameIdx: 0, libIdx: 0 },
        { ...base.details[0]!.spans[0]!, id: 2, kind: 'custom', nameIdx: 1, libIdx: 0 },
      ],
      methodStats: { truncated: false, rows: [{ libIdx: 0, count: 1, totalMs: 4, maxMs: 4 }] },
    };
    const session = makeSession({
      header: makeHeader({ privacy: { storageRead: true, networkBodies: false } }),
      details: [detail],
    });

    const imported = await store.importSession(JSON.stringify(session));
    const stored = readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8');
    const exported = (await store.exportSession(imported.item.id)).rawJson;

    for (const text of [stored, exported]) {
      expectNoLeaks(text);
      expect(text).toContain(LIB_REDACTED);
      expect(text).toContain(JSON.stringify(DB_LABEL_REDACTED));
    }
  });

  it('replaces every review probe URL with {url} through the recorder, its JSONL and its export', async () => {
    const dir = makeTempDir('lionscope-label-db-record-');
    const id = await recordDbSpans(
      dir,
      DB_LABEL_URL_CASES.map((c) => c.sql),
    );
    const store = new RecordedSessionStore({ dir });

    const jsonlDetail = detailOfJsonl(readFileSync(path.join(dir, `${id}.jsonl`), 'utf8'));
    const exported = JSON.parse((await store.exportSession(id)).rawJson) as RecordedSessionV1;

    expectDbLabelsRedacted(jsonlDetail.labels, DB_LABEL_URL_CASES);
    expectDbLabelsRedacted(exported.details[0]!.labels, DB_LABEL_URL_CASES);
    expect(jsonlDetail.labels.filter((label) => label.includes(DB_LABEL_URL_PLACEHOLDER)).length).toBe(
      new Set(DB_LABEL_URL_CASES.filter((c) => c.sql.includes('://')).map((c) => c.stored)).size,
    );
  });

  it('replaces them on import, in the stored file and the export, and refuses labels with control characters', async () => {
    const importable = DB_LABEL_URL_CASES.filter((c) => !CONTROL_OR_FORMAT.test(c.sql));
    const refused = DB_LABEL_URL_CASES.filter((c) => CONTROL_OR_FORMAT.test(c.sql));
    expect(refused.length).toBeGreaterThan(0);
    const base = makeSession();
    const sessionWithDbLabels = (labels: readonly string[]): RecordedSessionV1 =>
      makeSession({
        header: makeHeader({ privacy: { storageRead: true, networkBodies: false } }),
        details: [
          {
            ...base.details[0]!,
            labels: [...labels],
            libraries: ['com.squareup.okhttp3:okhttp'],
            spans: labels.map((_, index) => ({
              ...base.details[0]!.spans[0]!,
              id: index + 1,
              kind: 'db' as const,
              nameIdx: index,
              libIdx: 0,
            })),
          },
        ],
      });

    const dir = makeTempDir('lionscope-label-db-import-');
    const store = new RecordedSessionStore({ dir });
    const imported = await store.importSession(
      JSON.stringify(sessionWithDbLabels(importable.map((c) => c.sql))),
    );
    const jsonlDetail = detailOfJsonl(readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8'));
    const exported = JSON.parse((await store.exportSession(imported.item.id)).rawJson) as RecordedSessionV1;
    expectDbLabelsRedacted(jsonlDetail.labels, importable);
    expectDbLabelsRedacted(exported.details[0]!.labels, importable);

    // A raw line break or format character is not a valid stored label: the import is refused, nothing is written.
    const before = readdirSync(dir).sort();
    for (const { sql } of refused) {
      await expect(store.importSession(JSON.stringify(sessionWithDbLabels([sql])))).rejects.toBeInstanceOf(
        SessionStoreError,
      );
    }
    expect(readdirSync(dir).sort()).toEqual(before);
  });
});
