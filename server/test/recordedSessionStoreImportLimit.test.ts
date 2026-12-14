import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BREAKDOWN_CATEGORIES,
  MAX_SESSION_BYTES,
  MAX_SESSION_VISITS,
  type RecordedSessionV1,
  type RecordedVisitRecord,
  type VisitBreakdownEntry,
} from '@lionscope/protocol/reports';
import { RecordedSessionStore, SessionStoreError } from '../src/reports/sessionStore.ts';
import { PKG, makeHeader, makeSession } from './helpers/reportsHttpHarness.ts';

/**
 * Imports right at the 8 MiB session limit. The file's own id may be as long as the schema allows (64 characters);
 * the stored copy gets a shorter server id, and redaction can grow labels (`Bearer t` → `Bearer ‹redacted›`). Only
 * the stored JSONL, with the server id, decides whether an import fits.
 */

const LIMIT = MAX_SESSION_BYTES;
const LONG_SOURCE_ID = 'a'.repeat(64);
const SERVER_ID = 'ses_fixed_server_id_1';
const SCREENS = 100;
const PADDED_VISITS = 1_000;
/** Extra plain characters a padding visit's label takes (labels stay below the 256-character cap). */
const MAX_PAD_PER_LABEL = 200;

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'lionscope-store-import-limit-'));
  dirs.push(dir);
  return dir;
}

function screenKey(index: number): string {
  const className = `${PKG}.${'catalog'.repeat(28)}Activity${index}`;
  return `activity:${className}:${'Catalog'.repeat(28)}${index}`;
}

const BREAKDOWN = Object.fromEntries(
  BREAKDOWN_CATEGORIES.map((category): [string, VisitBreakdownEntry] => [
    category,
    { waitingMs: 120, parallelMs: 40, confidence: 'measured' },
  ]),
) as RecordedVisitRecord['breakdown'];

function makeVisit(visitId: number, label: string): RecordedVisitRecord {
  return {
    type: 'visit',
    visitId,
    screenKey: screenKey(visitId % SCREENS),
    label,
    enterMs: visitId * 1_000,
    exitMs: visitId * 1_000 + 900,
    timeToReadyMs: 650,
    timeToReadyConfidence: 'measured',
    durationMs: 900,
    ongoing: false,
    frames: { total: 50, late: 1, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown: BREAKDOWN,
  };
}

/**
 * `visitCount` visits: the first PADDED_VISITS carry `pad` plain characters spread over their labels (one stored byte
 * each), the rest are `Bearer t` labels that redaction makes 13 bytes longer.
 */
function makeLargeSession(visitCount: number, pad: number): RecordedSessionV1 {
  expect(pad).toBeLessThanOrEqual(PADDED_VISITS * MAX_PAD_PER_LABEL);
  const visits: RecordedVisitRecord[] = [];
  let left = pad;
  for (let id = 1; id <= visitCount; id += 1) {
    if (id <= PADDED_VISITS) {
      const extra = Math.min(left, MAX_PAD_PER_LABEL);
      left -= extra;
      visits.push(makeVisit(id, `pad${'a'.repeat(extra)}`));
    } else {
      visits.push(makeVisit(id, 'Bearer t'));
    }
  }
  return makeSession({
    // Long enough for one visit a second.
    header: makeHeader({ id: LONG_SOURCE_ID, endedAt: makeHeader().startedAt + (visitCount + 1) * 1_000 }),
    visits,
    startups: [],
    buckets: [],
    details: [],
  });
}

/** Stored JSONL bytes of `session` under SERVER_ID, measured by importing it into a scratch store. */
async function storedBytes(session: RecordedSessionV1): Promise<number> {
  const dir = makeTempDir();
  const store = new RecordedSessionStore({ dir, generateId: () => SERVER_ID });
  await store.importSession(JSON.stringify(session));
  return statSync(path.join(dir, `${SERVER_ID}.jsonl`)).size;
}

async function sessionWithStoredBytes(target: number): Promise<{ session: RecordedSessionV1; raw: string }> {
  // About 8,000 visits of ~1 KiB, sized from the largest visit numbers to land under the limit before padding.
  const sample = Buffer.byteLength(`${JSON.stringify(makeVisit(MAX_SESSION_VISITS, 'Bearer ‹redacted›'))}\n`);
  const visitCount = Math.min(MAX_SESSION_VISITS, Math.floor((LIMIT - 40_000) / sample));
  const base = await storedBytes(makeLargeSession(visitCount, 0));
  const pad = target - base;
  expect(pad).toBeGreaterThan(0);
  const session = makeLargeSession(visitCount, pad);
  return { session, raw: JSON.stringify(session) };
}

describe('RecordedSessionStore import at the session size limit', () => {
  it('accepts an import whose stored JSONL is exactly 8 MiB, though its own longer id would not fit', async () => {
    const { raw } = await sessionWithStoredBytes(LIMIT);
    // The file itself is within the limit, and with its 64-character id the JSONL would be over it.
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(LIMIT);

    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir, generateId: () => SERVER_ID });
    const imported = await store.importSession(raw);

    expect(imported.item.id).toBe(SERVER_ID);
    expect(statSync(path.join(dir, `${SERVER_ID}.jsonl`)).size).toBe(LIMIT);
    expect((await store.read(SERVER_ID)).session.visits.length).toBe(imported.session.visits.length);
  }, 60_000);

  it('refuses an import whose stored JSONL is one byte over 8 MiB as too large, and stores nothing', async () => {
    const { raw } = await sessionWithStoredBytes(LIMIT + 1);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(LIMIT);

    const dir = makeTempDir();
    const store = new RecordedSessionStore({ dir, generateId: () => SERVER_ID });
    const error = await store.importSession(raw).then(
      () => null,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(SessionStoreError);
    expect((error as SessionStoreError).code).toBe('payload_too_large');
    expect(readdirSync(dir)).toEqual([]);
  }, 60_000);
});
