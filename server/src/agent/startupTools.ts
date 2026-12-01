/** `get_app_startup`: cold/warm/hot TTID, TTFD, and (with SDK v15+) phase breakdown and startup stalls/inflations. */
import { z } from 'zod';
import { DEVICE_PROTOCOL_V15, MAX_STARTUP_RUNS } from '@lionscope/protocol';
import type { AppStartupClassificationSource } from '@lionscope/protocol';
import {
  APP_STARTUP_PHASE_LABELS,
  summarizeAppStartups,
  type AppStartupEnrichedRun,
  type StartupSourceSummary,
  type StartupTypeSummary,
} from '@lionscope/protocol/insights';
import { rangeInput, rangeView, timeRange } from './logTools.ts';
import { defineTool, READ_ONLY, UNTRUSTED_DESCRIPTION, UNTRUSTED_NOTE } from './tool.ts';
import { iso, round } from './views.ts';

const NO_SDK_NOTE =
  'No in-app SDK (device protocol 15+) is connected: system launch timings (am start -W, Displayed / Fully drawn) are still captured via ADB, without in-app phase breakdown.';

const CLASSIFICATION_RANK: Readonly<Record<AppStartupClassificationSource, number>> = {
  unknown: 0,
  process_start: 1,
  sdk_lifecycle: 2,
  am_start: 3,
  application_start_info: 4,
};

function typeSummaryView(summary: StartupTypeSummary) {
  return {
    count: summary.count,
    latestTtidMs: round(summary.latestTtidMs),
    minTtidMs: round(summary.minTtidMs),
    medianTtidMs: round(summary.medianTtidMs),
    maxTtidMs: round(summary.maxTtidMs),
    latestTtfdMs: round(summary.latestTtfdMs),
    medianTtfdMs: round(summary.medianTtfdMs),
  };
}

function sourceSummaryView(summary: StartupSourceSummary) {
  return {
    cold: typeSummaryView(summary.cold),
    warm: typeSummaryView(summary.warm),
    hot: typeSummaryView(summary.hot),
    unknown: typeSummaryView(summary.unknown),
  };
}

function bestClassificationSource(
  a: AppStartupClassificationSource,
  b: AppStartupClassificationSource,
): AppStartupClassificationSource {
  return CLASSIFICATION_RANK[a] >= CLASSIFICATION_RANK[b] ? a : b;
}

function runView(entry: AppStartupEnrichedRun) {
  const { run, linkedAdbRun, linked, stalls, inflates } = entry;
  const systemRun = linkedAdbRun ?? (run.source === 'adb' ? run : null);
  const sdkRun = run.source === 'sdk' ? run : null;
  const primary = linkedAdbRun ?? run;
  const classificationSource = linkedAdbRun
    ? bestClassificationSource(run.classificationSource, linkedAdbRun.classificationSource)
    : run.classificationSource;

  return {
    id: run.id,
    ...(linkedAdbRun !== null ? { linkedAdbId: linkedAdbRun.id } : {}),
    time: iso(primary.ts),
    displayedTime: primary.displayedTs === null ? null : iso(primary.displayedTs),
    fullyDrawnTime: primary.fullyDrawnTs === null ? null : iso(primary.fullyDrawnTs),
    pid: run.pid ?? linkedAdbRun?.pid ?? null,
    processStartTicks: run.processStartTicks ?? linkedAdbRun?.processStartTicks ?? null,
    type: run.type,
    classificationSource,
    activity: run.activity ?? linkedAdbRun?.activity ?? null,
    source: run.source,
    linked,
    ttidMs: round(primary.ttidMs),
    ttfdMs: round(primary.ttfdMs),
    sdkOriginTime: sdkRun !== null ? iso(sdkRun.ts) : null,
    sdkTtidMs: round(sdkRun?.ttidMs ?? null),
    sdkTtfdMs: round(sdkRun?.ttfdMs ?? null),
    displayedMs: round(systemRun?.displayedMs ?? null),
    displayedTotalMs: round(systemRun?.displayedTotalMs ?? null),
    fullyDrawnLogMs: round(systemRun?.fullyDrawnLogMs ?? null),
    amStart: systemRun?.amStart ?? null,
    phases: (sdkRun?.phases ?? []).map((phase) => ({
      kind: phase.kind,
      label: APP_STARTUP_PHASE_LABELS[phase.kind],
      startMs: round(phase.startMs),
      durationMs: round(phase.durationMs),
    })),
    milestones: (sdkRun?.milestones ?? []).map((milestone) => ({
      name: milestone.name,
      offsetMs: round(milestone.offsetMs),
    })),
    stalls: {
      count: stalls.count,
      totalMs: round(stalls.totalMs, 0),
      worstMs: round(stalls.worstMs, 0),
      topCulprit: stalls.topCulprit,
    },
    inflates: {
      sampleCount: inflates.sampleCount,
      confirmedMs: round(inflates.confirmedMs),
      maxMs: round(inflates.maxMs),
      slowestLayout: inflates.slowestLayout,
      windowCount: inflates.windowCount,
      windowTotalMs: round(inflates.windowTotalMs),
    },
  };
}

export const appStartupTool = defineTool({
  name: 'get_app_startup',
  title: 'App startup timings and phase breakdown',
  description: `Cold, warm, and hot app startup launches recorded in the session (up to the last ${MAX_STARTUP_RUNS} runs), newest first, with per-source summary statistics (summary.sdk and summary.adb kept separate so in-app and system clocks are never mixed; TTID reports latest/min/median/max and TTFD reports latest/median). Works in ADB-only mode (am start -W launch state/TotalTime/WaitTime, ActivityTaskManager/ActivityManager Displayed for TTID, Fully drawn for TTFD, and activity Start proc) and adds an in-app phase breakdown (process_init, content_providers, application_on_create, providers_and_app, activity_launch, activity_on_create, first_frame, to_fully_drawn) plus overlapping main-thread stalls and layout inflations when the debug SDK (device protocol 15+) is linked. Rows are stored per source; at read time, exactly one ADB cold row and one SDK cold row sharing the same (pid, processStartTicks) token are linked into one entry (linked: true, keeping ADB system timings in ttidMs/ttfdMs and SDK in-app timings in sdkOriginTime/sdkTtidMs/sdkTtfdMs without rebasing). Warm, hot, unmatched, or ambiguous rows stay separate per source ('sdk' and 'adb'). Filter by type and/or since / sinceMarker / untilMarker (pair with mark and launch_app --cold true for before/after checks). ${UNTRUSTED_DESCRIPTION}`,
  access: 'read',
  input: z.object({
    ...rangeInput,
    type: z
      .enum(['all', 'cold', 'warm', 'hot', 'unknown'])
      .default('all')
      .describe('Filter runs by launch type (default: all).'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_STARTUP_RUNS)
      .default(20)
      .describe(`Most runs returned, newest first (1-${MAX_STARTUP_RUNS}).`),
  }),
  annotations: READ_ONLY,
  async run({ since, sinceMarker, untilMarker, type, limit }, ctx) {
    const range = timeRange(ctx, { since, sinceMarker, untilMarker });
    const snapshot = ctx.sessions.getSnapshot();
    const summary = summarizeAppStartups(
      snapshot.appStartups ?? [],
      snapshot.stalls ?? [],
      snapshot.inflates ?? [],
      range.from,
      range.until - 1,
    );
    const filtered = type === 'all' ? summary.runs : summary.runs.filter((entry) => entry.run.type === type);
    const sdk = ctx.sessions.getSessionState().sdk;
    const capable = sdk?.connected === true && (sdk.protocolVersion ?? 0) >= DEVICE_PROTOCOL_V15;
    const hasSdkRun = summary.runs.some((entry) => entry.run.source === 'sdk');
    return {
      data: {
        untrusted: UNTRUSTED_NOTE,
        range: rangeView(range),
        sdk: {
          connected: sdk?.connected ?? false,
          capable,
        },
        ...(!capable && !hasSdkRun ? { note: NO_SDK_NOTE } : {}),
        totalRuns: filtered.length,
        summary: {
          sdk: sourceSummaryView(summary.bySource.sdk),
          adb: sourceSummaryView(summary.bySource.adb),
        },
        runs: filtered.slice(0, limit).map(runView),
      },
    };
  },
});
