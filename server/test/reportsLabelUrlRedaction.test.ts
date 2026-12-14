import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { RecordedDetailRecord, RecordedSessionV1 } from '@lionscope/protocol/reports';
import { buildDetailRecord } from '../src/reports/detailBuilder.ts';
import { RecordedSessionStore } from '../src/reports/sessionStore.ts';
import type { ScreenVisitRecord } from '../src/store/screenVisits.ts';
import type { StoredSpan } from '../src/store/spanStore.ts';
import { makeHeader, makeSession } from './helpers/reportsHttpHarness.ts';

/**
 * ADR 0006: URLs in every recorded label lose their query and fragment and get an id-templated path, before
 * truncation. That includes database span labels while Storage read is on (the permission only decides SQL masking)
 * and library labels, when recording, importing and exporting.
 */

const URL = 'https://example.test/users/424242?name=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT';
const DB_LABEL = `SELECT * FROM items WHERE link = '${URL}'`;
const DB_LABEL_REDACTED = "SELECT * FROM items WHERE link = 'example.test/users/{id}'";
const LIB = 'https://sdk.example.test/lib/424242?key=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT';
const LIB_REDACTED = 'sdk.example.test/lib/{id}';
const LEAKS = ['SYNTHETIC_QUERY', 'SYNTHETIC_FRAGMENT', '424242'];
/** SQL that must come through unchanged with Storage read on: placeholders, assignments and division. */
const PLAIN_SQL = [
  'SELECT * FROM items WHERE id=?1',
  'UPDATE t SET a=?,b=? WHERE id=?',
  'SELECT price/100 FROM items',
];
/** A quoted URL right after an operator, with userinfo, a numeric id, a query and a fragment. */
const COMPACT_DB_LABEL =
  "SELECT * FROM items WHERE link='https://user:SYNTHETIC_PW@example.com/a/424242?x=SYNTHETIC_QUERY#SYNTHETIC_FRAGMENT'";
const COMPACT_DB_LABEL_REDACTED = "SELECT * FROM items WHERE link='example.com/a/{id}'";

/**
 * Database labels whose URLs sit in escaped literals, next to comment punctuation or glued to another URL, with
 * their stored form (Storage read on) and text that must not survive (the review's five privacy assertions and more).
 */
const SQL_URL_CASES: ReadonlyArray<{ sql: string; stored: string; forbidden: RegExp }> = [
  {
    sql: "SELECT * FROM t WHERE url='https://demo:prefix''suffix@example.test/a/123?name=SYNTHETIC#fragment'",
    stored: "SELECT * FROM t WHERE url='example.test/a/{id}'",
    forbidden: /demo:|prefix|suffix|123|SYNTHETIC|#fragment/,
  },
  {
    sql: "SELECT * FROM t WHERE url='https://demo:pw@example.test/a/O''Neil/123?token=SYNTHETIC&name=VISIBLE#fragment'",
    stored: "SELECT * FROM t WHERE url='example.test/a/O''Neil/{id}'",
    forbidden: /demo:|pw@|123|SYNTHETIC|VISIBLE|#fragment/,
  },
  {
    sql: 'SELECT * FROM "https://demo:pw@example.test/a/""q""/123?x=SYNTHETIC#f"',
    stored: 'SELECT * FROM "example.test/a/""q""/{id}"',
    forbidden: /demo:|pw@|123|SYNTHETIC|#f/,
  },
  {
    sql: 'SELECT 1 -- https://example.test/a/123)',
    stored: 'SELECT 1 -- example.test/a/{id})',
    forbidden: /123/,
  },
  {
    sql: 'SELECT 1 -- https://example.test/a/123,',
    stored: 'SELECT 1 -- example.test/a/{id},',
    forbidden: /123/,
  },
  {
    sql: 'SELECT 1 -- https://example.test/a/123;',
    stored: 'SELECT 1 -- example.test/a/{id};',
    forbidden: /123/,
  },
  {
    sql: 'SELECT 1 /* see https://user:pw@example.com/a/123*/',
    stored: 'SELECT 1 /* see example.com/a/{id}*/',
    forbidden: /user:|pw@|123/,
  },
  {
    sql: 'SELECT 1 /*https://example.test/a/123?x=SYNTHETIC#f*/ WHERE id=?1',
    stored: 'SELECT 1 /*example.test/a/{id}*/ WHERE id=?1',
    forbidden: /123|SYNTHETIC|#f/,
  },
  {
    sql: 'SELECT 1 -- https://example.test/a/123,ftp://user:pw@localhost/b/456?x=SYNTHETIC#f',
    stored: 'SELECT 1 -- example.test/a/{id},localhost/b/{id}',
    forbidden: /ftp:|user:|pw@|123|456|SYNTHETIC|#f/,
  },
];

const PKG = 'com.example.harbor';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectNoLeaks(text: string): void {
  for (const leak of LEAKS) expect(text).not.toContain(leak);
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

describe('URL redaction in database and library labels', () => {
  it.each([true, false])('templates them when recording (Storage read %s)', (storageRead) => {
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

  it('templates them on import, in the stored file and in the export (Storage read on)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-label-urls-'));
    dirs.push(dir);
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

  it('keeps SQL placeholders, assignments and division and templates a compact quoted URL when recording', () => {
    const spans = [...PLAIN_SQL, COMPACT_DB_LABEL].map((name, index) =>
      storedSpan({ seqId: index + 1, id: 10 + index, kind: 'db', name }),
    );
    const { detail } = buildDetailRecord(visit, 'activity:x:Orders', 'slowest', spans, null, true, PKG);

    expectNoLeaks(JSON.stringify(detail));
    expect(JSON.stringify(detail)).not.toContain('SYNTHETIC_PW');
    expect(detail.labels).toEqual(expect.arrayContaining([...PLAIN_SQL, COMPACT_DB_LABEL_REDACTED]));
  });

  it('keeps that SQL and templates the compact URL on import, in the stored file and in the export', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-label-sql-'));
    dirs.push(dir);
    const store = new RecordedSessionStore({ dir });
    const base = makeSession();
    const labels = [...PLAIN_SQL, COMPACT_DB_LABEL];
    const detail: RecordedDetailRecord = {
      ...base.details[0]!,
      labels,
      libraries: ['com.squareup.okhttp3:okhttp'],
      spans: labels.map((_, index) => ({
        ...base.details[0]!.spans[0]!,
        id: index + 1,
        kind: 'db' as const,
        nameIdx: index,
        libIdx: 0,
      })),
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
      expect(text).not.toContain('SYNTHETIC_PW');
      for (const label of [...PLAIN_SQL, COMPACT_DB_LABEL_REDACTED])
        expect(text).toContain(JSON.stringify(label));
    }
  });

  it('templates escaped, punctuated and glued URLs in database labels when recording', () => {
    const spans = SQL_URL_CASES.map(({ sql }, index) =>
      storedSpan({ seqId: index + 1, id: 10 + index, kind: 'db', name: sql }),
    );
    const { detail } = buildDetailRecord(visit, 'activity:x:Orders', 'slowest', spans, null, true, PKG);

    expect(detail.labels).toEqual(expect.arrayContaining(SQL_URL_CASES.map(({ stored }) => stored)));
    for (const { forbidden } of SQL_URL_CASES) {
      for (const label of detail.labels) expect(label).not.toMatch(forbidden);
    }
  });

  it('templates them on import, in the stored file and in the export', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-label-sql-urls-'));
    dirs.push(dir);
    const store = new RecordedSessionStore({ dir });
    const base = makeSession();
    const detail: RecordedDetailRecord = {
      ...base.details[0]!,
      labels: SQL_URL_CASES.map(({ sql }) => sql),
      libraries: ['com.squareup.okhttp3:okhttp'],
      spans: SQL_URL_CASES.map((_, index) => ({
        ...base.details[0]!.spans[0]!,
        id: index + 1,
        kind: 'db' as const,
        nameIdx: index,
        libIdx: 0,
      })),
    };
    const session = makeSession({
      header: makeHeader({ privacy: { storageRead: true, networkBodies: false } }),
      details: [detail],
    });

    const imported = await store.importSession(JSON.stringify(session));
    const stored = readFileSync(path.join(dir, `${imported.item.id}.jsonl`), 'utf8');
    const exported = (await store.exportSession(imported.item.id)).rawJson;

    const storedDetail = JSON.parse(
      stored.split('\n').find((line) => line.includes('"type":"detail"')) ?? '{}',
    ) as RecordedDetailRecord;
    const exportedDetail = (JSON.parse(exported) as RecordedSessionV1).details[0]!;

    for (const labels of [storedDetail.labels, exportedDetail.labels]) {
      expect(labels).toEqual(expect.arrayContaining(SQL_URL_CASES.map((c) => c.stored)));
      for (const { forbidden } of SQL_URL_CASES) {
        for (const label of labels) expect(label).not.toMatch(forbidden);
      }
    }
  });
});
