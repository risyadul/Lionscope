import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_SESSION_DETAIL_BYTES,
  analyzeRecordedSession,
  isDetailSlotAlias,
  type RecordedDetailRecord,
  type RecordedSessionV1,
} from '@lionscope/protocol/reports';
import { RecordedSessionStore } from '../src/reports/sessionStore.ts';
import {
  detailLines,
  recordSlotReplacementSession,
  startDetailRecorderHarness,
} from './helpers/detailRecorderHarness.ts';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lionscope-detail-budget-'));
  dirs.push(dir);
  return dir;
}

function payloadKey(record: RecordedDetailRecord): string {
  const { slot: _slot, ...payload } = record;
  return JSON.stringify(payload);
}

/** Fails on a second detail line carrying the same payload for the same visit, whatever its slot. */
function expectNoDuplicatePayloads(lines: readonly { record: RecordedDetailRecord }[]): void {
  const seen = new Set<string>();
  for (const { record } of lines) {
    const key = `${record.visitId}\0${payloadKey(record)}`;
    expect(seen.has(key), `duplicate detail payload for visit ${record.visitId}`).toBe(false);
    seen.add(key);
  }
}

function lineBytes(lines: readonly { line: string }[]): number {
  return lines.reduce((sum, { line }) => sum + Buffer.byteLength(`${line}\n`, 'utf8'), 0);
}

function refsOf(session: RecordedSessionV1, screenName: string) {
  return analyzeRecordedSession(session).screens.find((s) => s.screenKey.endsWith(`:${screenName}`))
    ?.detailVisitIds;
}

const LARGE_VISIT_SPANS = 1_500;
const SCREENS = 8;

/**
 * Real-app shape over ~6.5 minutes: 8 screens whose first visit is large (it fills both slots), faster typical visits
 * later, late method stats, and the busiest screen's slowest visit (7.74 s) arriving at the end.
 */
async function recordLongSession(dir: string) {
  const h = startDetailRecorderHarness(dir);
  const firstVisitIds: number[] = [];
  for (let s = 0; s < SCREENS; s += 1) {
    const visitId = h.visit(s, 2_000, LARGE_VISIT_SPANS);
    firstVisitIds.push(visitId);
    h.methodStats(visitId);
    h.gap(20_000);
  }
  const typicalVisitIds: number[] = [];
  for (let s = 0; s < SCREENS; s += 1) {
    if (s > 0) {
      // Include a 1.0 s fast visit on Screen1..7 so 1.5 s breaks the 2-visit exact tie and wins median.
      h.visit(s, 1_000, 2);
      h.gap(5_000);
    }
    typicalVisitIds.push(h.visit(s, 1_500, 4));
    h.gap(20_000);
  }
  h.gap(30_000);
  const slowVisitId = h.visit(0, 7_740, LARGE_VISIT_SPANS);
  await h.recorder.stopRecording();
  return { h, firstVisitIds, typicalVisitIds, slowVisitId };
}

const FIXTURE_7F437D9 = path.join(import.meta.dirname, 'fixtures', 'reports-detail-slots-7f437d9');
// Ids in the fixture recorded by 7f437d9 with `recordSlotReplacementSession`.
const FIXTURE_IDS = { id: 'ses_mj44k740_98a9d36e', x: 1, z: 2, y: 3, w: 4 };

describe('SessionRecorder detail budget', () => {
  it('keeps the late slowest visit detail in a long many-screen session within the default budget', async () => {
    const dir = await makeTempDir();
    const { h, firstVisitIds, typicalVisitIds, slowVisitId } = await recordLongSession(dir);

    const store = new RecordedSessionStore({ dir });
    const { session } = await store.read(h.id);
    expect(session.header.endedAt! - session.header.startedAt).toBeGreaterThan(6 * 60 * 1000);

    // Show details path: Screen0's 3 visits (~1.5 s, ~2.0 s, ~7.74 s) make firstVisitIds[0] the true median.
    expect(refsOf(session, 'Screen0')).toEqual({ slowest: slowVisitId, median: firstVisitIds[0] });
    const slowDetail = await store.getVisitDetail(h.id, slowVisitId);
    expect(slowDetail.slots).toEqual(['slowest']);
    expect(slowDetail.detail.spans).toHaveLength(LARGE_VISIT_SPANS);
    expect(session.truncations.map((t) => t.reason)).not.toContain('max_detail_bytes');

    for (let s = 1; s < SCREENS; s += 1) {
      expect(refsOf(session, `Screen${s}`)).toEqual({
        slowest: firstVisitIds[s],
        median: typicalVisitIds[s],
      });
      const first = await store.getVisitDetail(h.id, firstVisitIds[s]!);
      expect(first.detail.spans).toHaveLength(LARGE_VISIT_SPANS);
      expect(first.detail.methodStats?.rows).toHaveLength(1);
    }
  });

  it('writes each distinct visit payload once and charges exactly the detail bytes written', async () => {
    const dir = await makeTempDir();
    const { h } = await recordLongSession(dir);

    const lines = detailLines(await readFile(path.join(dir, `${h.id}.jsonl`), 'utf8'));
    expectNoDuplicatePayloads(lines);
    expect(h.chargedDetailBytes()).toBe(lineBytes(lines));
    expect(lineBytes(lines)).toBeLessThanOrEqual(MAX_SESSION_DETAIL_BYTES);
  });

  it('resolves both slots to the right visits after a slot moves off a visit that filled both', async () => {
    const dir = await makeTempDir();
    const { h, x, z, y, w } = await recordSlotReplacementSession(dir);

    const lines = detailLines(await readFile(path.join(dir, `${h.id}.jsonl`), 'utf8'));
    expectNoDuplicatePayloads(lines);
    expect(h.chargedDetailBytes()).toBe(lineBytes(lines));
    // x: payload, alias for median, stats update (both slots), stats update once z took slowest (median only).
    expect(lines.filter(({ record }) => record.visitId === x).map(({ record }) => record.slot)).toEqual([
      'slowest',
      'median',
      'slowest',
      'median',
    ]);
    expect(lines.filter(({ record }) => isDetailSlotAlias(record))).toHaveLength(2);

    const store = new RecordedSessionStore({ dir });
    const { session } = await store.read(h.id);
    expect(refsOf(session, 'Screen0')).toEqual({ slowest: z, median: x });
    expect(refsOf(session, 'Screen1')).toEqual({ slowest: y, median: w });

    const median = await store.getVisitDetail(h.id, x);
    expect(median.slots).toEqual(['median']);
    expect(median.detail.spans).toHaveLength(3);
    expect(median.detail.methodStats?.rows[0]?.count).toBe(6);
    const slowest = await store.getVisitDetail(h.id, z);
    expect(slowest.slots).toEqual(['slowest']);
    expect(slowest.detail.spans).toHaveLength(3);
    const both = await store.getVisitDetail(h.id, y);
    expect(both.slots).toEqual(['slowest']);
    expect(both.detail.spans).toHaveLength(3);
  });

  it('still caps distinct details at the detail budget with a max_detail_bytes marker', async () => {
    const dir = await makeTempDir();
    const maxDetailBytes = 600_000;
    const h = startDetailRecorderHarness(dir, { maxDetailBytes });
    for (let s = 0; s < SCREENS; s += 1) {
      h.visit(s, 2_000, LARGE_VISIT_SPANS);
      h.gap(20_000);
    }
    await h.recorder.stopRecording();

    const lines = detailLines(await readFile(path.join(dir, `${h.id}.jsonl`), 'utf8'));
    expect(lines.length).toBeGreaterThan(0);
    expectNoDuplicatePayloads(lines);
    expect(h.chargedDetailBytes()).toBe(lineBytes(lines));
    expect(lineBytes(lines)).toBeLessThanOrEqual(maxDetailBytes);

    const { session } = await new RecordedSessionStore({ dir }).read(h.id);
    const marker = session.truncations.find((t) => t.reason === 'max_detail_bytes');
    expect(marker).toMatchObject({ limit: maxDetailBytes, limitKind: 'bytes' });
    expect(session.visits).toHaveLength(SCREENS);
  });

  it('reads, analyzes and round-trips a 7f437d9 recording with duplicate slot lines', async () => {
    const dir = await makeTempDir();
    await copyFile(`${FIXTURE_7F437D9}.jsonl`, path.join(dir, `${FIXTURE_IDS.id}.jsonl`));
    await copyFile(`${FIXTURE_7F437D9}.meta.json`, path.join(dir, `${FIXTURE_IDS.id}.meta.json`));
    const raw = await readFile(path.join(dir, `${FIXTURE_IDS.id}.jsonl`), 'utf8');
    const rawLines = detailLines(raw);
    // The fixture really has the old shape: the same payload under both slots.
    expect(rawLines.length).toBeGreaterThan(new Set(rawLines.map(({ record }) => payloadKey(record))).size);
    expect(rawLines.some(({ record }) => isDetailSlotAlias(record))).toBe(false);

    const store = new RecordedSessionStore({ dir });
    const { session } = await store.read(FIXTURE_IDS.id);
    // In this frozen 7f437d9 fixture, visit `z` has `timeToReadyMs: null` (`durationMs: 4000`), so aligned with
    // `Screens`, `Screen0` ranks only its timed visit `x` (`1500.8 ms`) into both detail slots.
    expect(refsOf(session, 'Screen0')).toEqual({ slowest: FIXTURE_IDS.x, median: FIXTURE_IDS.x });
    expect(refsOf(session, 'Screen1')).toEqual({ slowest: FIXTURE_IDS.y, median: FIXTURE_IDS.w });
    const xDetail = await store.getVisitDetail(FIXTURE_IDS.id, FIXTURE_IDS.x);
    expect(xDetail.slots).toEqual(['slowest', 'median']);
    expect(xDetail.detail.spans).toHaveLength(3);
    expect(xDetail.detail.methodStats?.rows[0]?.count).toBe(6);

    await expectExportImportRoundTrip(store, FIXTURE_IDS.id, [FIXTURE_IDS.x, FIXTURE_IDS.y, FIXTURE_IDS.w]);
  });

  it('exports each payload once and imports it back with the same slots and details', async () => {
    const dir = await makeTempDir();
    const { h, firstVisitIds, typicalVisitIds, slowVisitId } = await recordLongSession(dir);
    // Screen0's first visit (2.0 s) is the true median of [1.5 s, 2.0 s, 7.74 s], so only typicalVisitIds[0] drops.
    await expectExportImportRoundTrip(new RecordedSessionStore({ dir }), h.id, [
      ...firstVisitIds,
      ...typicalVisitIds.slice(1),
      slowVisitId,
    ]);
  });
});

async function expectExportImportRoundTrip(
  store: RecordedSessionStore,
  id: string,
  visitIds: readonly number[],
): Promise<void> {
  const { session } = await store.read(id);
  const exported = await store.exportSession(id);
  const exportedDetails = (JSON.parse(exported.rawJson) as RecordedSessionV1).details;
  expectNoDuplicatePayloads(exportedDetails.map((record) => ({ record })));

  const imported = await store.importSession(exported.rawJson);
  const { session: reread } = await store.read(imported.item.id);
  expect(analyzeRecordedSession(reread).screens.map((s) => [s.screenKey, s.detailVisitIds])).toEqual(
    analyzeRecordedSession(session).screens.map((s) => [s.screenKey, s.detailVisitIds]),
  );
  for (const visitId of visitIds) {
    const before = await store.getVisitDetail(id, visitId);
    const after = await store.getVisitDetail(imported.item.id, visitId);
    expect(after.slots).toEqual(before.slots);
    expect(after.detail).toEqual(before.detail);
  }

  // Exporting the import again gives the same details.
  const reexported = await store.exportSession(imported.item.id);
  expect((JSON.parse(reexported.rawJson) as RecordedSessionV1).details).toEqual(exportedDetails);
}
