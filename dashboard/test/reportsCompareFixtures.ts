/**
 * Synthetic Reports Compare fixtures owned by R17 (unit tests and Compare Playwright specs).
 * Kept separate from `reportsSessionsFixtures.ts` so R16 and R17 never share a fixture file.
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
export const IMPORTED_BEFORE_ID = 'ses_lantern_imported_before';
export const NO_CHANGE_BEFORE_ID = 'ses_lantern_nc_before';
export const NO_CHANGE_AFTER_ID = 'ses_lantern_nc_after';
export const TOO_FEW_VISITS_BEFORE_ID = 'ses_lantern_few_before';
export const TOO_FEW_VISITS_AFTER_ID = 'ses_lantern_few_after';
export const NO_READY_BEFORE_ID = 'ses_lantern_noready_before';
export const NO_READY_AFTER_ID = 'ses_lantern_noready_after';
export const OFFSET_BEFORE_ID = 'ses_lantern_offset_before';
export const OFFSET_AFTER_ID = 'ses_lantern_offset_after';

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

export function buildComparableTrio(): RecordedSessionV1[] {
  return [buildAfterSession(), buildBeforeSession(), buildEarlySession()];
}

export function buildAllSessions(): RecordedSessionV1[] {
  return [buildPhoneSession(), buildAfterSession(), buildBeforeSession(), buildCutSession()];
}

/** An imported copy of the before session with its own id and `importedAt` timestamp. */
export function buildImportedBeforeSession(
  importedAt = BASE_STARTED_AT + 3 * DAY_MS,
  overrides: Partial<RecordedSessionHeader> = {},
): RecordedSessionV1 {
  const source = buildBeforeSession();
  return {
    ...source,
    header: {
      ...source.header,
      id: IMPORTED_BEFORE_ID,
      title: 'Lantern route check (copy)',
      importedAt,
      ...overrides,
    },
  };
}

/** Comparable pair with no screen changing past max(100 ms, 10%), 1 cold start each, and >= 1,000 frames. */
export function buildNoChangePair(
  options: { sameVersion?: boolean } = {},
): [RecordedSessionV1, RecordedSessionV1] {
  const sameVersion = options.sameVersion ?? true;
  nextVisitId = 1;
  const before = session(
    header({
      id: NO_CHANGE_BEFORE_ID,
      title: 'Lantern day before',
      startedAt: BASE_STARTED_AT,
    }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [1_620, 1_630, 1_640], () => checkout(900)),
      ...series(HOME_KEY, 'Home', 130_000, [560, 570, 580], () => inflateOnly(190)),
      ...series(SETTINGS_KEY, 'Settings', 250_000, [440], () => inflateOnly(140)),
    ],
    { startups: [startup(4_780, 0)], buckets: buckets(14) },
  );
  const after = session(
    header({
      id: NO_CHANGE_AFTER_ID,
      title: 'Lantern steady check',
      startedAt: BASE_STARTED_AT + DAY_MS,
      endedAt: BASE_STARTED_AT + DAY_MS + 600_000,
      app: {
        ...before.header.app,
        versionName: sameVersion ? '2.3.0' : '2.3.1',
        versionCode: sameVersion ? 230 : 231,
      },
    }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [1_600, 1_610, 1_620], () => checkout(890)),
      ...series(HOME_KEY, 'Home', 130_000, [550, 560, 570], () => inflateOnly(185)),
      ...series(SETTINGS_KEY, 'Settings', 250_000, [430], () => inflateOnly(135)),
    ],
    { startups: [startup(4_760, 0)], buckets: buckets(14) },
  );
  return [after, before];
}

/** Comparable pair where no screen reaches 3 visits on both sides and frames are under 1,000. */
export function buildNotEnoughDataPair(): [RecordedSessionV1, RecordedSessionV1] {
  nextVisitId = 1;
  const before = session(
    header({
      id: TOO_FEW_VISITS_BEFORE_ID,
      title: 'Lantern baseline walk',
      startedAt: BASE_STARTED_AT,
    }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [1_600, 1_610, 1_620], () => checkout(900)),
      ...series(HOME_KEY, 'Home', 130_000, [550, 560, 570], () => inflateOnly(180)),
      ...series(SEARCH_KEY, 'Search', 250_000, [420, 440], () => search(140), 'approximate'),
    ],
    { startups: [startup(4_760, 0)], buckets: [buckets(14)[0]!] },
  );
  const after = session(
    header({
      id: TOO_FEW_VISITS_AFTER_ID,
      title: 'Lantern quick look',
      startedAt: BASE_STARTED_AT + DAY_MS,
      endedAt: BASE_STARTED_AT + DAY_MS + 300_000,
      app: { ...before.header.app, versionName: '2.4.0', versionCode: 240 },
    }),
    [
      ...series(CHECKOUT_KEY, 'Checkout', 10_000, [1_900], () => checkout(1_100)),
      ...series(HOME_KEY, 'Home', 130_000, [560, 580], () => inflateOnly(185)),
    ],
    { startups: [startup(5_110, 0)], buckets: [buckets(26)[0]!] },
  );
  return [after, before];
}

/** Comparable pair with visits lacking timeToReadyMs (`not_available` screen verdict). */
export function buildNotAvailablePair(): [RecordedSessionV1, RecordedSessionV1] {
  nextVisitId = 1;
  const before = session(
    header({ id: NO_READY_BEFORE_ID, title: 'Lantern untimed one', startedAt: BASE_STARTED_AT }),
    [visit(HOME_KEY, 'Home', 10_000, null, {})],
  );
  const after = session(
    header({
      id: NO_READY_AFTER_ID,
      title: 'Lantern untimed two',
      startedAt: BASE_STARTED_AT + DAY_MS,
      endedAt: BASE_STARTED_AT + DAY_MS + 600_000,
      app: { ...before.header.app, versionName: '2.4.0', versionCode: 240 },
    }),
    [visit(HOME_KEY, 'Home', 10_000, null, {})],
  );
  return [after, before];
}

/** Comparable pair where Checkout slowed (+0.40 s) while Layout inflation moved the opposite way (−0.15 s). */
export function buildOffsettingCausePair(): [RecordedSessionV1, RecordedSessionV1] {
  nextVisitId = 1;
  const before = session(
    header({ id: OFFSET_BEFORE_ID, title: 'Lantern offset before', startedAt: BASE_STARTED_AT }),
    series(CHECKOUT_KEY, 'Checkout', 10_000, [1_000, 1_000, 1_000], () => ({
      api: { waitingMs: 300, parallelMs: 0, confidence: 'measured' },
      inflate: { waitingMs: 400, parallelMs: 0, confidence: 'measured' },
    })),
  );
  const after = session(
    header({
      id: OFFSET_AFTER_ID,
      title: 'Lantern offset after',
      startedAt: BASE_STARTED_AT + DAY_MS,
      endedAt: BASE_STARTED_AT + DAY_MS + 600_000,
      app: { ...before.header.app, versionName: '2.4.0', versionCode: 240 },
    }),
    series(CHECKOUT_KEY, 'Checkout', 10_000, [1_400, 1_400, 1_400], () => ({
      api: { waitingMs: 850, parallelMs: 0, confidence: 'measured' },
      inflate: { waitingMs: 250, parallelMs: 0, confidence: 'measured' },
    })),
  );
  return [after, before];
}

/** Comparable pair where before recorded SDK startups and after recorded adb startups. */
export function buildSdkVsAdbStartPair(): [RecordedSessionV1, RecordedSessionV1] {
  const before = buildBeforeSession();
  const after = buildAfterSession();
  return [
    { ...after, startups: after.startups.map((item) => ({ ...item, source: 'adb' as const })) },
    before,
  ];
}
