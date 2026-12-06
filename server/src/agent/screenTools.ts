/**
 * `get_screen_summary` and `get_screen_timeline`: per-screen-visit summaries and paged span timelines
 * (ADR 0005). Reads need no new permission; request bodies follow Network bodies and database labels
 * follow Storage read.
 */
import { z } from 'zod';
import { SPAN_KINDS, type SpanKind } from '@lionscope/protocol';
import {
  decodeTimelineCursor,
  DEFAULT_TIMELINE_LIMIT,
  depsFromAgentContext,
  getScreenVisitSummary,
  getScreenVisitTimeline,
  MAX_TIMELINE_LIMIT,
  resolveScreenVisit,
} from './screenSummaryService.ts';
import { defineTool, READ_ONLY, ToolError, UNTRUSTED_DESCRIPTION } from './tool.ts';
import type { AgentContext } from './tool.ts';
import { truncate } from './views.ts';

const VALID_SPAN_KINDS: ReadonlySet<string> = new Set(SPAN_KINDS);
const spanKindSchema = z.enum(SPAN_KINDS);

/** Accepts one span kind (`"api"`) or comma-separated kinds (`"api,db"`), matching HTTP `?kind=api,db`. */
const spanKindCsvSchema = z
  .string()
  .min(1)
  .max(128)
  .superRefine((value, ctx) => {
    const parts = value.split(',');
    if (parts.length > SPAN_KINDS.length) {
      ctx.addIssue({
        code: 'custom',
        message: `At most ${SPAN_KINDS.length} span kinds may be listed`,
      });
      return;
    }
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.length === 0) {
        ctx.addIssue({ code: 'custom', message: 'Span kind list cannot contain an empty entry' });
        return;
      }
      if (!VALID_SPAN_KINDS.has(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid span kind "${trimmed}" (expected one of: ${SPAN_KINDS.join(', ')})`,
        });
        return;
      }
    }
  });

function parseKindInput(kind: string | readonly SpanKind[] | undefined): SpanKind[] | undefined {
  if (kind === undefined) return undefined;
  if (Array.isArray(kind)) return [...kind];
  return (kind as string).split(',').map((part) => part.trim() as SpanKind);
}

const nonBlankFilter = z
  .string()
  .max(256)
  .refine((value) => value.trim().length > 0, 'must not be blank');

function requireVisit(ctx: AgentContext, selector: { visitId?: number; screen?: string }) {
  if (selector.visitId !== undefined && selector.screen !== undefined) {
    throw new ToolError('Pass either visitId or screen, not both');
  }
  const visit = resolveScreenVisit(ctx.sessions, selector);
  if (visit) return visit;
  if (selector.visitId !== undefined) {
    throw new ToolError(
      `No screen visit ${selector.visitId}: it never existed or is no longer kept (10-minute window); get_summary lists recent visits`,
    );
  }
  const visits = ctx.sessions.getScreenVisits();
  if (selector.screen !== undefined) {
    const recent = [
      ...new Set(
        visits
          .slice(-10)
          .reverse()
          .map((entry) => entry.screen.name),
      ),
    ];
    throw new ToolError(
      `No screen visit matching "${truncate(selector.screen.trim(), 100)}"; recent screens: ${recent.join(', ') || 'none'}`,
    );
  }
  throw new ToolError(
    'No screen visits recorded yet in this session (requires an active or completed profiling session with the in-app SDK)',
  );
}

export const screenSummaryTool = defineTool({
  name: 'get_screen_summary',
  title: 'Per-screen visit summary',
  description: `Per-screen-visit performance summary (ADR 0005): time to ready (Lionscope.reportFullyDrawn, Activity.reportFullyDrawn, or approximate settle heuristic), main-thread blocking (enriched with Running/Runnable/Sleeping/IO thread states when a parsed Perfetto capture overlaps), top libraries by synchronous main-thread span self time (excluding async spans such as Glide/Coil image loads), async work (image loads and other non-HTTP async spans with merged wallMs and per-library totals), HTTP network activity grouped by library (marking third-party SDK traffic), database queries, layout inflation, frame jank (FrameTimeline app-vs-SurfaceFlinger jank on API 31+, or SDK FrameMetrics with Perfetto slow-frame CPU phase breakdowns on API 29-30), ART GC events when Perfetto is present, unlinked background work during the visit, carried-over spans, and warm-JIT instrumentation overhead lower bound. Never requires Perfetto: works from SDK data alone (protocol 16 spans/methodStats or pre-protocol-16 streams). Every finding carries confidence (measured/sampled/approximate) and sources; overlaps are worded "during", never "caused by". Omit visitId and screen for the most recent visit, pass screen to pick the newest matching visit, or pass visitId from get_summary's recentVisits (pass at most one of visitId or screen). Reads need no new permission; includeBodies follows the Network bodies permission, and database query labels follow the Storage read permission. Drill down into individual spans with get_screen_timeline. ${UNTRUSTED_DESCRIPTION}`,
  access: 'read',
  input: z.object({
    visitId: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe("Screen visit id from get_summary's recentVisits; omit for the most recent visit."),
    screen: nonBlankFilter
      .optional()
      .describe(
        'Screen name or class substring (case-insensitive, non-blank) to pick the newest matching visit (mutually exclusive with visitId).',
      ),
    topLibrariesLimit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(10)
      .describe('Most libraries ranked by main-thread span self time (1-50).'),
    includeMethodStats: z
      .boolean()
      .default(false)
      .describe('Include top per-visit method aggregate rows when available (protocol 16).'),
    includeBodies: z
      .boolean()
      .default(false)
      .describe(
        'Include HTTP request/response bodies on requests during this visit (follows the Network bodies permission).',
      ),
  }),
  annotations: READ_ONLY,
  async run({ visitId, screen, topLibrariesLimit, includeMethodStats, includeBodies }, ctx) {
    const visit = requireVisit(ctx, {
      ...(visitId !== undefined ? { visitId } : {}),
      ...(screen !== undefined ? { screen } : {}),
    });
    const deps = depsFromAgentContext(ctx);
    return {
      data: getScreenVisitSummary(deps, visit, {
        topLibrariesLimit,
        includeMethodStats,
        includeBodies,
      }),
    };
  },
});

export const screenTimelineTool = defineTool({
  name: 'get_screen_timeline',
  title: 'Per-screen visit timeline',
  description: `Keyset-paged chronological timeline of protocol 16 spans recorded for one screen visit (ADR 0005), ordered by monotonic start time: each span carries id, parent, kind (api/db/inflate/lifecycle/message/task/image/compose/method/custom), name, lib, thirdParty, thread ('main' or Linux tid), async (true when recording asynchronous/cross-thread work such as image loads or HTTP requests), startNs, durNs, startOffsetMs from visit enter, durationMs, derived selfMs, attribution (causal/main_thread/during_visit), ownWork, confidence (measured/approximate), carriedOver, and linked HTTP exchange metadata when ref.http is present. When a parsed Perfetto system trace overlaps the visit, also includes a \`perfetto\` overlay mapped via clock anchors (FrameTimeline jank frames on API 31+, slow CPU frame phase breakdowns on API 29+, main-thread scheduler states, GC events/waits, and the export URL). Filter by kind (single kind, comma-separated string such as 'api,db', or array), thread, lib (matches resolved 'app' label, raw coordinate, or display name), thirdParty, minDurationMs, or includeBackground: false (own work only). Pass nextCursor back as cursor for the next page (keyset-stable across store evictions and new spans). Omit visitId and screen for the most recent visit, pass screen to pick the newest matching visit, or pass visitId from get_summary or get_screen_summary (pass at most one of visitId or screen). Reads need no new permission; includeBodies follows the Network bodies permission, and database span labels follow the Storage read permission. ${UNTRUSTED_DESCRIPTION}`,
  access: 'read',
  input: z.object({
    visitId: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER)
      .optional()
      .describe('Screen visit id from get_summary or get_screen_summary; omit for the most recent visit.'),
    screen: nonBlankFilter
      .optional()
      .describe(
        'Screen name or class substring (case-insensitive, non-blank) to pick the newest matching visit (mutually exclusive with visitId).',
      ),
    kind: z
      .union([spanKindCsvSchema, z.array(spanKindSchema).min(1).max(SPAN_KINDS.length)])
      .optional()
      .describe(
        "Filter to one or more span kinds: a single kind ('api'), comma-separated list ('api,db'), or array (api, db, inflate, lifecycle, message, task, image, compose, method, custom).",
      ),
    thread: z
      .union([z.enum(['all', 'main', 'background']), z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)])
      .default('all')
      .describe("Filter by thread: 'all', 'main', 'background', or a numeric Linux thread id (tid)."),
    lib: nonBlankFilter
      .optional()
      .describe(
        "Only spans whose library label (resolved 'app', coordinate, or display name) contains this substring (case-insensitive).",
      ),
    thirdParty: z
      .boolean()
      .optional()
      .describe('true: only third-party library spans; false: only app spans.'),
    minDurationMs: z
      .number()
      .finite()
      .min(0)
      .optional()
      .describe('Only spans with duration at least this many ms.'),
    includeBackground: z
      .boolean()
      .default(true)
      .describe('Include unlinked background spans overlapping this visit (approximate confidence).'),
    includeBodies: z
      .boolean()
      .default(false)
      .describe(
        'Include HTTP request/response bodies on api spans linked to an HTTP exchange (follows the Network bodies permission).',
      ),
    cursor: z.string().min(1).max(128).optional().describe('Opaque nextCursor from the previous page.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_TIMELINE_LIMIT)
      .default(DEFAULT_TIMELINE_LIMIT)
      .describe(`Most spans returned per page (1-${MAX_TIMELINE_LIMIT}).`),
  }),
  annotations: READ_ONLY,
  async run(
    {
      visitId,
      screen,
      kind,
      thread,
      lib,
      thirdParty,
      minDurationMs,
      includeBackground,
      includeBodies,
      cursor,
      limit,
    },
    ctx,
  ) {
    const after = cursor === undefined ? undefined : decodeTimelineCursor(cursor);
    if (cursor !== undefined && after === null) {
      throw new ToolError('Invalid pagination cursor: pass nextCursor from the previous page');
    }
    const visit = requireVisit(ctx, {
      ...(visitId !== undefined ? { visitId } : {}),
      ...(screen !== undefined ? { screen } : {}),
    });
    const deps = depsFromAgentContext(ctx);
    const kinds = parseKindInput(kind);
    return {
      data: getScreenVisitTimeline(deps, visit, {
        ...(kinds !== undefined ? { kinds } : {}),
        thread,
        ...(lib !== undefined ? { lib } : {}),
        ...(thirdParty !== undefined ? { thirdParty } : {}),
        ...(minDurationMs !== undefined ? { minDurationMs } : {}),
        includeBackground,
        includeBodies,
        ...(after ? { after } : {}),
        limit,
      }),
    };
  },
});
