# Profiling reports: snapshot format, bounds, and privacy

Lionscope represents saved and exported profiling sessions as self-contained, versioned JSON snapshots
(`ReportSnapshotV1`). The snapshot contract lives in `@lionscope/protocol/report` (`protocol/src/report.ts`),
and server-side Zod v4 runtime validation lives in `protocol/src/reportSchema.ts` (re-exported from
`@lionscope/protocol`).

Keeping types and constants in a dependency-free `@lionscope/protocol/report` entrypoint avoids bundling `zod`
into the browser dashboard, preserving the dashboard's strict `default-src 'self'` Content Security Policy
(where `zod` would otherwise probe `new Function` at module load time).

## Snapshot format (`ReportSnapshotV1`)

Every snapshot declares `schemaVersion: 1` (`REPORT_SCHEMA_VERSION`) and carries seven top-level sections:

- **Metadata**: report `id` (`rpt_<epochMsBase36>_<8hex>` when persisted, or `'live'` for an unsaved live
  snapshot), `title`, `notes`, `tags`, `createdAt`, `updatedAt`, `sessionStartedAt`, `windowStartTs`,
  `windowEndTs`, `durationMs`, and `ongoingAtCapture`.
- **`environment`**: package name, optional app version, device serial/model/product, Android API level,
  emulator flag and renderer, CPU core count, vsync period, SDK connection state and negotiated device protocol
  version (retained across session stop), SDK options, effective frame source (`sdk`, `gfxinfo`, `mixed`, or
  `none`), active runtime permissions, and Lionscope server version.
- **`privacy`**: machine-checked flags asserting `includesRawLogcat: false`, `includesHttpBodies: false`,
  `httpRedacted: true`, plus `storageReadAllowed` and `dbLabelsMasked`.
- **`dataQuality`**: truncation and downsampling flags (`truncated`, `truncatedStreams`, `downsampledStreams`),
  span store counters (`droppedSpans`, `evictedSpans`, `totalSpansSeen`), `droppedFrames`, Perfetto presence and
  truncation flags, `approximateClock`, and human-readable caveat notes.
- **`aggregates`**:
  - `kpis`: precomputed session-wide KPIs, including exact `p50`/`p90`/`p99`/`max` frame durations computed
    before stripping raw per-frame `durationsMs[]` arrays.
  - `byScreen`: per-screen scorecard rows keyed by `${kind}:${className}:${name}` (or `name` for legacy
    breakdown-only rows) for single-session reading and Before vs After comparison.
  - `byLibrary`: session-wide library attribution rows keyed by exact wire `lib` coordinate (`app`,
    `androidx.*`, Maven `group:artifact`), using Lionscope's ownership rules (`androidx` is `thirdParty: true`,
    `app` and `${packageName}:*` are `thirdParty: false`).
  - `bottlenecks`: ranked session findings with `confidence` (`measured`, `sampled`, `approximate`) and
    `sources`.
  - `startup` (optional): per-source (`adb` vs `sdk`) cold/warm/hot startup summaries.
- **`tables`**: shared 0-indexed interned tables (`tables.labels` for span/method names and `tables.libraries`
  for `SnapshotLibraryEntry` records) so repeated labels and coordinates are stored once per snapshot.
- **`visits`**: captured screen visits (`ReportVisitEntry`), each holding its precomputed ADR 0005
  `ScreenSummary`, compact interned `spans` (`CompactReportSpan`, including exact decimal nanosecond `selfNs`
  and `selfMs` alongside `async`, `sectioned`, `startup`, and `refHttp`), optional compact `methodStats`, and
  optional embedded `perfetto` timeline overlays (`ReportVisitPerfetto`). Works uniformly for Protocol 16
  sessions, pre-v16 SDK sessions (without spans/monotonic timestamps), and ADB-only sessions (`visits: []`).
- **`streams`**: bounded, privacy-filtered session streams (`cpu`, `memory`, `frames` without `durationsMs`,
  `breakdown`, `screens`, `events`, `stalls`, `strictMode`, `inflates`, `viewTrees`, `http` summaries,
  `savedStates`, `transactionFailures`, `appStartups`, and redacted `crashes`).

### Shared `VisitFlameResponse` wire contract

Live per-visit flame reads (`GET /api/screens/visits/:id/flame`) and offline snapshot adapters share one
`VisitFlameResponse` contract (`visit`, `totalSpans`, `returnedSpans`, `truncated`, `threads`, `kinds`,
interned `tables`, `spans`, optional `methodStats`, optional `perfetto`, optional linked `http` summaries, and
`dbLabelsAvailable`). Live responses may include a `perfetto.exportUrl` for `.pftrace` export; persisted
snapshots strictly omit `exportUrl` so offline reports never render dead links.

## Size, retention, and per-stream bounds

All bounds are exported as named constants and `REPORT_LIMITS` from `@lionscope/protocol/report` and enforced
by `reportSnapshotV1Schema`:

| Bound / stream                               | Constant                                | Limit                     |
| -------------------------------------------- | --------------------------------------- | ------------------------- |
| Max single report file size (UTF-8 JSON)     | `MAX_REPORT_BYTES`                      | `16 MiB` (`16 777 216` B) |
| Max saved reports retained on disk           | `MAX_SAVED_REPORTS`                     | `50`                      |
| Max aggregate saved-report storage           | `MAX_REPORTS_TOTAL_BYTES`               | `256 MiB`                 |
| Max embedded Perfetto budget per snapshot    | `MAX_REPORT_PERFETTO_BYTES`             | `512 KiB` (`524 288` B)   |
| CPU samples                                  | `MAX_REPORT_CPU_SAMPLES`                | `1 200`                   |
| Memory samples                               | `MAX_REPORT_MEMORY_SAMPLES`             | `600`                     |
| Frame samples (`ReportFrameSample`)          | `MAX_REPORT_FRAME_SAMPLES`              | `1 200`                   |
| Frame breakdown samples                      | `MAX_REPORT_BREAKDOWN_SAMPLES`          | `1 200`                   |
| Screen spans                                 | `MAX_REPORT_SCREEN_SPANS`               | `1 000`                   |
| Timeline events                              | `MAX_REPORT_TIMELINE_EVENTS`            | `1 000`                   |
| Screen visits                                | `MAX_REPORT_VISITS`                     | `500`                     |
| Spans per visit                              | `MAX_REPORT_VISIT_SPANS`                | `5 000`                   |
| Total spans across all visits                | `MAX_REPORT_TOTAL_SPANS`                | `25 000`                  |
| HTTP summaries                               | `MAX_REPORT_HTTP_SUMMARIES`             | `2 000`                   |
| Main-thread stalls                           | `MAX_REPORT_STALLS`                     | `500`                     |
| StrictMode samples                           | `MAX_REPORT_STRICT_MODE`                | `500`                     |
| Layout inflation samples                     | `MAX_REPORT_INFLATES`                   | `2 000`                   |
| View tree snapshots                          | `MAX_REPORT_VIEW_TREES`                 | `500`                     |
| Saved-state reports                          | `MAX_REPORT_SAVED_STATES`               | `500`                     |
| `TransactionTooLarge` failures               | `MAX_REPORT_TRANSACTION_FAILURES`       | `200`                     |
| App startup runs                             | `MAX_REPORT_APP_STARTUPS`               | `50`                      |
| Crash summaries                              | `MAX_REPORT_CRASHES`                    | `100`                     |
| Interned labels (`tables.labels`)            | `MAX_REPORT_LABELS`                     | `16 384`                  |
| Interned libraries (`tables.libraries`)      | `MAX_REPORT_LIBRARIES`                  | `4 096`                   |
| Per-visit `methodStats` rows                 | `MAX_REPORT_METHOD_STATS_ROWS`          | `200`                     |
| Perfetto jank frames / CPU frames / segments | `MAX_REPORT_PERFETTO_*`                 | `500` / `200` / `1 000`   |
| Perfetto GC events / GC waits                | `MAX_REPORT_PERFETTO_GC_EVENTS / WAITS` | `200` / `200`             |

## Privacy defaults

Report snapshots are designed to stay safe to store locally and share across runs without leaking raw app
secrets:

- **No raw logcat.** `ReportStreams` has no `logs` stream, `.strict()` rejects unknown `logs` keys, and
  `privacy.includesRawLogcat` must be `false`. Only redacted crash summaries (`streams.crashes`) are kept.
- **No HTTP headers or bodies.** `streams.http` holds `ReportHttpSummary` (`HttpExchange`) metadata only —
  never request/response headers or bodies — and `privacy.includesHttpBodies` must be `false`.
- **Pre-cut URL and free-text redaction.** `privacy.httpRedacted` must be `true`. Builders redact full URLs
  before truncating to `MAX_HTTP_SUMMARY_URL_CHARS`, and redact free-text fields (`error.message`,
  `StrictModeSample.message`, and crash text) using Lionscope's shared redaction helpers (see
  [Network](network.md) and [Security model](../security.md)).
- **`Storage read` permission adherence.** When **Storage read** is disabled (server setting or client header),
  database span labels (`kind: 'db'`) are masked as `[hidden: storage read disabled]` before interning and
  summarizing, with `privacy.storageReadAllowed: false`, `privacy.dbLabelsMasked: true`, and `labelHidden: true`
  on affected spans.
- **No live server export links.** Persisted `ReportVisitPerfetto` overlays omit `exportUrl` (enforced by
  `reportVisitPerfettoSchema`), so offline snapshots never carry dead `/api/system-trace/.../export.pftrace`
  URLs.

## Validation invariants

`parseReportSnapshot` and `reportSnapshotV1Schema` validate every untrusted or imported snapshot before use:

1. Reject payloads larger than `MAX_REPORT_BYTES` (`16 MiB` UTF-8) before JSON parsing.
2. Require exact `schemaVersion: 1` and reject unknown keys on every object (`.strict()`).
3. Validate every monotonic nanosecond string (`startNs`, `durNs`, `selfNs`, `totalNs`, `maxNs`, `enterMonoNs`,
   `exitMonoNs`, and Perfetto `monoNs`) against `MONO_NS_PATTERN` and signed 64-bit `Long.MAX_VALUE`.
4. Verify in a single O(S) pass across all visits and spans that:
   - every `nameIdx`, `libIdx`, and `methodIdx` is within bounds of `tables.labels` / `tables.libraries`;
   - every `visit.id` is unique across `visits[]`;
   - every `span.id` and `span.seqId` is unique within each `visit.spans[]`;
   - total spans across visits do not exceed `MAX_REPORT_TOTAL_SPANS` (`25 000`);
   - total embedded Perfetto JSON bytes do not exceed `MAX_REPORT_PERFETTO_BYTES` (`512 KiB`).
