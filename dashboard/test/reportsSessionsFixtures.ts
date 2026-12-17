/**
 * Synthetic Reports Sessions and Compare fixtures shared by unit tests and the Playwright real-API spec.
 * Every package, screen, device and number is made up.
 *
 * - BEFORE and AFTER: the same emulator, comparable; Checkout gets faster (a MEASURED API driver), Search gets
 *   slower (a SUSPECTED database driver), Home shows no real change, Settings has too few visits, Help is only
 *   in BEFORE and Profile only in AFTER.
 * - PHONE: a physical device on cellular, so it is not comparable with either.
 * - CUT: an interrupted recording on the same emulator.
 */
import { DEFAULT_SDK_OPTIONS } from '@lionscope/protocol';
import {
  RECORDED_SESSION_SCHEMA_VERSION,
  type RecordedBucketRecord,
  type RecordedSessionHeader,
  type RecordedSessionV1,
  type RecordedStartupRecord,
  type RecordedVisitRecord,
  type VisitBreakdown,
} from '@lionscope/protocol/reports';

export const LANTERN_PKG = 'com.example.lantern';
export const CHECKOUT_KEY = `activity:${LANTERN_PKG}.CheckoutActivity:Checkout`;
export const SEARCH_KEY = `activity:${LANTERN_PKG}.SearchActivity:Search`;
export const HOME_KEY = `activity:${LANTERN_PKG}.HomeActivity:Home`;
export const SETTINGS_KEY = `fragment:${LANTERN_PKG}.SettingsFragment:Settings`;
export const HELP_KEY = `activity:${LANTERN_PKG}.HelpActivity:Help`;
export const PROFILE_KEY = `fragment:${LANTERN_PKG}.ProfileFragment:Profile`;

export const BEFORE_ID = 'ses_lantern_before';
export const AFTER_ID = 'ses_lantern_after';
export const PHONE_ID = 'ses_lantern_phone';
export const CUT_ID = 'ses_lantern_cut';
export const EARLY_ID = 'ses_lantern_early';
export const IMPORTED_ID = 'ses_lantern_imported';

const DAY_MS = 86_400_000;
const BASE_STARTED_AT = 1_765_400_000_000;

function header(overrides: Partial<RecordedSessionHeader> & Pick<RecordedSessionHeader, 'id' | 'title'>) {
  const startedAt = overrides.startedAt ?? BASE_STARTED_AT;
  const base: RecordedSessionHeader = {
    type: 'header',
    id: overrides.id,
    schemaVersion: RECORDED_SESSION_SCHEMA_VERSION,
    startedAt,
    endedAt: startedAt + 600_000,
    status: 'complete',
    title: overrides.title,
    kept: false,
    app: {
      packageName: LANTERN_PKG,
      versionName: '2.3.0',
      versionCode: 230,
      debuggable: true,
      sdkVersion: '0.14.0',
      sdkOptions: { ...DEFAULT_SDK_OPTIONS },
    },
    device: {
      model: 'Pixel 8',
      apiLevel: 35,
      emulator: true,
      renderer: 'host',
      refreshRateHz: 60,
      cores: 8,
    },
    network: { type: 'wifi', mocksActive: false },
    privacy: { storageRead: true, networkBodies: true },
  };
  return { ...base, ...overrides };
}

let nextVisitId = 1;

function visit(
  screenKey: string,
  label: string,
  enterMs: number,
  timeToReadyMs: number | null,
  breakdown: VisitBreakdown,
  confidence: 'measured' | 'approximate' = 'measured',
): RecordedVisitRecord {
  const durationMs = (timeToReadyMs ?? 600) + 500;
  return {
    type: 'visit',
    visitId: nextVisitId++,
    screenKey,
    label,
    enterMs,
    exitMs: enterMs + durationMs,
    timeToReadyMs,
    timeToReadyConfidence: timeToReadyMs === null ? undefined : confidence,
    durationMs,
    ongoing: false,
    frames: { total: 90, late: 4, frozen: 0 },
    stalls: { count: 0, blockedMs: 0 },
    breakdown,
  };
}

function checkout(apiMs: number): VisitBreakdown {
  return {
    api: { waitingMs: apiMs, parallelMs: 0, confidence: 'measured' },
    inflate: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
  };
}

function search(dbMs: number): VisitBreakdown {
  return { db: { waitingMs: dbMs, parallelMs: 0, confidence: 'approximate' } };
}

function inflateOnly(ms: number): VisitBreakdown {
  return { inflate: { waitingMs: ms, parallelMs: 0, confidence: 'measured' } };
}

function series(
  key: string,
  label: string,
  startMs: number,
  values: readonly number[],
  breakdown: (index: number) => VisitBreakdown,
  confidence: 'measured' | 'approximate' = 'measured',
): RecordedVisitRecord[] {
  return values.map((ms, index) =>
    visit(key, label, startMs + index * 30_000, ms, breakdown(index), confidence),
  );
}

function startup(ttidMs: number, atMs = 0): RecordedStartupRecord {
  return {
    type: 'startup',
    atMs,
    launchType: 'cold',
    ttidMs,
    ttfdMs: ttidMs + 400,
    source: 'sdk',
    phases: [{ kind: 'process_init', startMs: 0, durationMs: 300 }],
  };
}

/** Three separate cold launches (Compare needs 3 per side before it calls a change). */
function coldLaunches(ttidMs: number): RecordedStartupRecord[] {
  return [0, 5_000, 10_000].map((atMs) => startup(ttidMs, atMs));
}

function buckets(late: number): RecordedBucketRecord[] {
  return [10_000, 20_000, 30_000].map((atMs) => ({
    type: 'bucket',
    atMs,
    frames: { total: 400, late, frozen: 0 },
    cpuPercent: { mean: 22, max: 40 },
    memoryPssKbMax: 150_000,
    stallCount: 0,
    screen: HOME_KEY,
  }));
}

function session(
  head: RecordedSessionHeader,
  visits: RecordedVisitRecord[],
  extra: Partial<RecordedSessionV1> = {},
): RecordedSessionV1 {
  return {
    header: head,
    visits,
    startups: [],
    buckets: [],
    details: [],
    crashes: [],
    anrs: [],
    truncations: [],
    ...extra,
  };
}

export function buildBeforeSession(): RecordedSessionV1 {
  nextVisitId = 1;
  return session(
    header({ id: BEFORE_ID, title: 'Lantern route check', startedAt: BASE_STARTED_AT }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [2_350, 2_400, 2_450, 2_500], () => checkout(1_600)),
      ...series(SEARCH_KEY, 'Search', 130_000, [880, 900, 920, 940], () => search(300), 'approximate'),
      ...series(HOME_KEY, 'Home', 250_000, [580, 600, 620, 640], () => inflateOnly(200)),
      ...series(SETTINGS_KEY, 'Settings', 370_000, [480, 520], () => inflateOnly(150)),
      ...series(HELP_KEY, 'Help', 430_000, [700, 720, 740], () => inflateOnly(250)),
    ],
    { startups: coldLaunches(1_400), buckets: buckets(12) },
  );
}

export function buildAfterSession(): RecordedSessionV1 {
  nextVisitId = 1;
  return session(
    header({
      id: AFTER_ID,
      title: 'Lantern route check again',
      startedAt: BASE_STARTED_AT + DAY_MS,
      endedAt: BASE_STARTED_AT + DAY_MS + 720_000,
      kept: true,
      app: {
        packageName: LANTERN_PKG,
        versionName: '2.4.0',
        versionCode: 240,
        debuggable: true,
        sdkVersion: '0.14.0',
        sdkOptions: { ...DEFAULT_SDK_OPTIONS },
      },
    }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [1_650, 1_700, 1_750, 1_800], () => checkout(900)),
      ...series(
        SEARCH_KEY,
        'Search',
        130_000,
        [1_280, 1_300, 1_320, 1_340],
        () => search(700),
        'approximate',
      ),
      ...series(HOME_KEY, 'Home', 250_000, [620, 640, 660, 680], () => inflateOnly(210)),
      ...series(SETTINGS_KEY, 'Settings', 370_000, [500, 540], () => inflateOnly(160)),
      ...series(PROFILE_KEY, 'Profile', 430_000, [450, 470, 490], () => inflateOnly(120)),
    ],
    { startups: coldLaunches(1_900), buckets: buckets(20) },
  );
}

export function buildPhoneSession(): RecordedSessionV1 {
  nextVisitId = 1;
  return session(
    header({
      id: PHONE_ID,
      title: 'Lantern on a field phone',
      startedAt: BASE_STARTED_AT + 2 * DAY_MS,
      device: {
        model: 'Field Phone 5',
        apiLevel: 34,
        emulator: false,
        renderer: null,
        refreshRateHz: 90,
        cores: 8,
      },
      network: { type: 'cellular', mocksActive: false },
    }),
    [...series(CHECKOUT_KEY, 'Checkout', 10_000, [2_900, 3_000, 3_100], () => checkout(2_000))],
  );
}

export function buildCutSession(): RecordedSessionV1 {
  nextVisitId = 1;
  return session(
    header({
      id: CUT_ID,
      title: 'Lantern stopped early',
      startedAt: BASE_STARTED_AT - DAY_MS,
      endedAt: null,
      status: 'interrupted',
    }),
    [...series(HOME_KEY, 'Home', 10_000, [610, 630], () => inflateOnly(200))],
  );
}

/** A third complete recording on the same emulator, comparable with BEFORE and AFTER and older than both. */
export function buildEarlySession(): RecordedSessionV1 {
  const source = buildBeforeSession();
  return {
    ...source,
    header: {
      ...source.header,
      id: EARLY_ID,
      title: 'Lantern first run',
      startedAt: BASE_STARTED_AT - 2 * DAY_MS,
      endedAt: BASE_STARTED_AT - 2 * DAY_MS + 600_000,
    },
  };
}

/** An imported copy of BEFORE_ID carrying its original name and start time plus `importedAt`. */
export function buildImportedSession(importedAt = BASE_STARTED_AT + 3 * DAY_MS): RecordedSessionV1 {
  const source = buildBeforeSession();
  return {
    ...source,
    header: {
      ...source.header,
      id: IMPORTED_ID,
      importedAt,
    },
  };
}

/** Three complete, mutually comparable recordings, newest first: AFTER, BEFORE, EARLY. */
export function buildComparableTrio(): RecordedSessionV1[] {
  return [buildAfterSession(), buildBeforeSession(), buildEarlySession()];
}

/** All four fixture sessions, newest first as the server lists them. */
export function buildAllSessions(): RecordedSessionV1[] {
  return [buildPhoneSession(), buildAfterSession(), buildBeforeSession(), buildCutSession()];
}
