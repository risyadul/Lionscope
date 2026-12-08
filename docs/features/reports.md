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

## Before vs After comparison (`?view=report&compare=1`)

The Report workspace includes a **Compare (Before vs After)** mode built on the pure, dependency-free
`diffReportSnapshots(before, after)` engine exported from `@lionscope/protocol/report`
(`protocol/src/reportDiff.ts`). Because the diff engine imports no `zod` or dynamic code generation, the
dashboard evaluates comparisons locally in the browser under its strict `default-src 'self'` CSP.

### Workflow and URL state

- Switch between **Single Report** and **Compare (Before vs After)** in the Report control bar.
- Compare **Saved vs Saved** snapshots or a **Saved Baseline vs Live Session** (`Refresh Live` rebuilds the
  live snapshot on demand). Use **Swap** to flip Before and After roles cleanly.
- Bookmarkable query parameters (`?view=report&compare=1&before=<id|live>&after=<id|live>`) stay in sync
  while Compare mode is open and are cleared automatically when returning to **Single Report**, deleting a
  referenced snapshot, or navigating to another workspace.

### Delta semantics and deadband noise floors

Every `MetricDelta` classifies changes into `improved`, `regressed`, `unchanged`, or `unavailable` using
explicit metric polarities (`lower_is_better` for jank, frame latency, startup TTID/TTFD, stalls, CPU, and
memory; `higher_is_better` for mean FPS; `neutral` for counts such as rendered frames or per-library share
shifts) and two-tier deadband noise floors:

- Missing or non-finite values on either side produce `unavailable` (never `0` or `NaN`).
- Equal values (`before === after`, including `0 -> 0`) produce `delta: 0, deltaPercent: 0, unchanged`;
  changes from `0 -> X` keep `deltaPercent: null` so division by zero never occurs.
- Continuous metrics suppress measurement jitter below per-unit hard and soft floors (for example, `±0.5 pp`
  for percentages, `±1.0 ms` for frame/self time, `±5.0 ms` for startup/stall latency, `±2.0 MB` for memory
  PSS, and `±1.0 FPS` for frame rate). Discrete failure counts (`crashCount`, `transactionFailureCount`,
  `httpErrorCount`, `httpFailedCount`, `stallCount`, `strictModeCount`) disable relative noise floors so
  regressions like `100 -> 101` always surface as `regressed`.

### Condition-mismatch checks

Before reading deltas, the comparison banner evaluates both snapshots across 15 environment and data-quality
checks grouped by severity (`Critical`, `Warning`, `Info`), or displays a compact **Conditions matched**
indicator when no mismatches exist:

- **Critical**: different app package, emulator vs physical device, emulator software renderer
  (`SwiftShader`/`lavapipe`), or different frame data sources (`sdk`, `gfxinfo`, `mixed`, `none`).
- **Warning**: different device models, Android API levels, display refresh rates (`vsyncPeriodMs` differing
  by `> 0.5 ms`), SDK protocol versions (same-protocol stopped vs live snapshots do not trigger a false
  mismatch), SDK capture options, or truncated/downsampled/dropped capture data.
- **Info**: different device serials on the same model, session duration skew (`>= 2x`), different SDK or app
  versions, and runtime permission differences.

### Paired vs unpaired screens and libraries

- Screens join by composite key `${kind}:${className}:${name}` (falling back to `name` only for legacy
  breakdown-only rows); libraries join by exact wire `lib` coordinate.
- Paired aggregate rollups (`Paired screens aggregate` and `Paired libraries aggregate`) compute totals and
  weighted medians strictly across rows present in **both** snapshots (`presence === 'both'`).
- Screens and libraries present in only one capture are rendered in separate **Unpaired** tables with
  **Before only** and **After only** badges so added or removed screens/libraries never skew paired deltas.
- Per-library share shifts (`pp`) are presented as neutral shifts alongside main-thread self-time deltas so
  optimizing one library does not falsely flag an unchanged library as regressed; overall non-app
  (`3rd-Party + AndroidX`) main-thread share uses `lower_is_better` with a `0.5 pp` deadband.

### Privacy in comparisons

Comparisons operate strictly on already-redacted `ReportSnapshotV1` payloads: raw logcat, HTTP headers/bodies,
and unredacted URLs are never included, masked database labels stay masked, and all snapshot titles, screen
names, and library coordinates render strictly as plain text.
