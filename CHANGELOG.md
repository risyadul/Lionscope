# Changelog

All notable changes to Lionscope are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/). The npm package, the server and the Android SDK share one version.

## [Unreleased]

### Added

- The native performance cursor now aligns thread count, Java heap and p90 frame time with
  the hovered sample, hiding stale measurements in gaps.

- Desktop device selection keeps the chosen app list when slower replies arrive from another device.

- Direct ADB waits for a replacement process during app restarts, deduplicates frames across
  windows and infers the refresh interval on devices without frame deadlines.

- The native heap worker reserves time for fallback when processing large files. The CLI
  marks archive metadata as untrusted and refuses symbolic links at file open.

- The macOS app’s bundled server can use the Rust HPROF reader for captured heaps, sharing
  the same summary format with existing dashboard, CLI and MCP clients.

- Select a view in the desktop Layout Inspector’s frozen screenshot to reveal its bounds and
  tree entry. The selection is shared with dashboard and agent clients.

- Desktop Network loads selected HTTP request and response headers and bodies on demand. The
  native client preserves the SDK’s redaction and truncation indicators.

- The native waterfall shortens labels to class and method, shows full names on selection,
  and supports main-thread filtering and longest-first ordering.

- Desktop Storage browses preferences, registered Room schemas and paged rows. It discards
  sensitive values when the view closes, permissions change or the original SDK link is lost.

- Direct ADB mode in the Rust desktop and CLI profiles CPU, memory, frames and Logcat on a
  selected device without Node.js. The shared server remains available for SDK and agent workflows.

- `lionscope-mcp` connects stdio clients to the existing local server using the official Rust SDK.
  The server continues to enforce permissions when listing and calling tools.

- The macOS packaging script builds an ad-hoc signed Lionscope app with the native CLI and local server assets.

- [Lionscope Desktop](docs/native.md) brings live profiling, a device mirror, screen visits, Logcat,
  stalls, request summaries, view inspection, recorded visits and local artifact analysis to Rust and GPUI.
  The web dashboard, SDK and agent endpoints continue to use the same local server.

- Rust clients can read live metrics, visits, screen frames and recorded sessions from the existing
  local server. The native CLI supports `status` and `query` with JSON arguments.

- The native Rust CLI reads HPROF summaries and inventories Android archive sizes locally.
  Run `lionscope-native analyze` with an HPROF, APK, AAB, AAR or JAR file.

- Live Performance groups four readouts above Telemetry, visits and full-width Logcat. Heap shows measured
  snapshot records beside capture controls. Visit trace exports now require confirmation because they include
  other processes. First-use Android CLI profiler failures include download guidance, and switching idle
  devices clears the previous API level.

- The dashboard groups device actions under the device name and keeps Stop available during offline APK
  analysis. The mirror docks on the right, with settings above the screen and navigation below. Storage,
  Heap and the visit waterfall start full width. Rail tooltips dismiss on activation and keyboard navigation
  no longer opens a mirror drawer.

- **Shared visit waterfall** (#204). Live and Reports now share step search, critical path, zoom and
  function timings. Live traces align frame, Compose, GC and main-thread activity with the selected
  time range. Inspect a linked HTTP call or open it in Network directly from a step.

- **Storage and Device & E2E** (#207). Browse sources, run SQL and review conditional row edits in a
  three-pane workbench. Install local or uploaded APKs, open deep links, manage runtime permissions,
  confirm app data resets and read credential-redacted notifications alongside the device mirror.
- **Layout Inspector and Network** (#206). Inspect a frozen hierarchy beside its live editors, or use
  Android CLI screenshot labels to locate and tap targets when a screen exposes no child views.
  Network now shows library attribution, expands when you hide the mirror and opens mocks in a keyboard-accessible dialog.
- **APK Analyzer** (#205). Open Artifacts to inspect APK, AAB, AAR and JAR files without a device.
  Compare recent builds, review R8 diagnostics and permission changes, or import Android CLI JSON locally.
- **Live Performance** (#203). Follow six live metrics beside a docked device mirror. Record Perfetto
  traces with optional Compose events, compare heap dump sizes and inspect redacted JVM and native crashes.
- **Obsidian Signal dashboard** (#202). Switch between Live, Reports and the APK Analyzer without
  interrupting a recording. The shared command bar includes Android CLI setup, APK installation,
  Permissions and a System, Light or Dark theme. Use the full-width navigation drawer on phones.
- **JVM heap dumps** (#200). Capture HPROF on API 29+ or Perfetto on API 31+ with the Android CLI.
  Use `capture_heap_dump` and `get_heap_dumps` for agent summaries or the local `/api/heap-dumps` routes
  for sensitive raw downloads and deletion.
- **Persistent Perfetto traces and Compose** (#199). Keep up to 10 traces across restarts and link them
  to local Reports. On API 31+, Android CLI can prepare a trace before launch and collect Compose evidence
  for visit summaries and timelines. Basic capture still works over adb on API 29+.
- **Static Android artifact analysis** (#201). Use `analyze_artifact` or the local HTTP API to inspect
  APKs, AABs, JARs and AARs without a device. Stream uploads up to 512 MiB and review recent summaries.
  Full analysis retries in basic mode when the R8 pack cannot download.
- **App setup and screenshot labels** (#198). `install_apk` tries Android CLI delta install when available
  and falls back to adb. Request numbered screenshots for sparse UI trees, tap by label or resolve labels
  in batches. Dashboard HTTP routes support APK uploads, deep links, permissions, data reset, redacted
  notifications and screenshot labels.

- **Optional Android CLI detection** (#197). Check `lionscope status`, the agent `status` tool or
  `GET /api/status` for availability. Lionscope probes supported commands with metrics disabled and
  continues profiling with adb when the CLI is absent.

- **Reports** (ADR 0006, epic `#147`, `#148`–`#157`): a recorded performance workspace at `/reports` for sessions
  Lionscope records automatically, answering which screen was slow, by how much, why, and whether a change fixed it
  (the before/after request in `#41`). See [Reports](docs/features/reports.md).
  - **Recording** (`#151`): every profiling session is written while it runs, on by default, to
    `${LIONSCOPE_STATE_DIR:-~/.lionscope}/reports/sessions/` as append-only `<id>.jsonl` plus a `<id>.meta.json`
    sidecar (`0700`/`0600`, symlink-safe): app version, build type, SDK version and options, device, renderer,
    network type and mocks (new start-time `dumpsys package` / `dumpsys connectivity` probes), the permissions in
    force, screen visits with time to ready, frames, stalls and a waiting-path vs parallel breakdown per category,
    startups, 10 s buckets, the slowest and a near-median detail visit per screen, and crash/ANR times. Visits wait
    out a `2 s` late-span grace window so the SDK's follow-up flush attaches. Unfinished sessions become
    `interrupted` on the next start. Turn it off per port with `--disable-session-recording` (back on with
    `--allow-session-recording`) or per run with `LIONSCOPE_RECORD_SESSIONS=0`; the agents' `status` tool reports
    the recorder.
  - **Bounds and privacy** (`#149`, `#151`): `RecordedSessionV1` types, bounds and a dependency-free validator in
    `@lionscope/protocol/reports`. Per session `10,000` visits, `720` buckets, `100` screens, 2 detail visits per
    screen and `8 MiB` (`4 MiB` for details, each visit's details written once), with truncation markers when a bound is hit; the store keeps `30`
    sessions / `256 MiB`, removes the oldest unkept sessions first, never removes kept ones, and stops recording
    with a visible notice when only kept sessions are left. No HTTP headers or bodies, logcat text, Storage values
    or stack text are written; URLs in labels (including library names) become `host/path/{id}` templates, while
    each URL in a database span label is replaced with `{url}` from its scheme up to the next ASCII whitespace or
    line break (non-ASCII spaces and zero-width characters do not end it; a raw ASCII space does),
    credential-like values are masked, and DB/SQL labels are masked while Storage read
    is off (redaction helpers ported from closed PR `#141`). The header's free text (title, version name, SDK
    version, device model) only gets the credential masking, and a renamed title is stored without it.
  - **Analysis** (`#150`): pure functions shared by the dashboard and future tools: per-screen median, p90, fastest
    and slowest time to ready; statuses (OK `< 1 s`, A bit slow `1–1.5 s`, Slow `> 1.5 s`; startup against the
    Android vitals limits; late frames `< 5 %` / `5–10 %` / `> 10 %` of the session); up to 3 findings ranked by
    user time lost; every claim labelled `MEASURED` (from a measurement: measured causal spans on the waiting path,
    or a slow start's TTID) or `SUSPECTED` with what would confirm it; comparability with every "Not comparable" reason; and per-screen comparison with "No real
    change" below `max(100 ms, 10 %)` and "Not enough data" with 1 or 2 timed visits on a side (mismatch rules and deadbands
    ported from closed PR `#142`). App start uses one source per session: a session with any SDK startup report
    (with or without times) is measured by the SDK alone (adb rows are ignored and no longer written once it has
    one, so a launch the SDK did not report is not counted); a session without one is measured by adb, with `am
start` and `Displayed` written as one row where the Profiler's own association pairs them (calibrated clock,
    matching durations). Startup rows are written as they settle, like other records, and late same-source updates
    (a late `am start` or `Fully drawn` line, an SDK revision) are applied when the session stops normally (from the
    last 200 observed startup runs, skipped past the session byte limit; an interrupted session keeps whichever
    complete version of its file was in place). A screen's time to ready uses SDK startups only. Compare's app start
    uses the same 3-launch and `max(100 ms, 10 %)` rules, and reads Not comparable when one session was measured by
    the SDK and the other by adb. Under `#170`, screens with median `<= 1.5 s` and at least one visit `> 1.5 s` get
    the `Sometimes slow` status; Findings rank by total extra wait over `1 s` across every ready visit plus estimated
    late-frame cost, exposing typed `impact` (`extra_wait` with `extraWaitMs`/`extraWaitLabel`, vs
    `estimated_late_frame_cost` with `estimatedCostMs`/`estimatedCostLabel`); screen summaries expose `meanTimeToReadyMs`,
    per-visit `unexplainedWaitingMs` and `overlapWaitingMs`, and detail-derived `breakdownStepOrder`; durations `>= 0.1 s`
    use seconds with two decimals (`0.10 s`) while shorter spans stay in ms (`0 s` for zero), with Unicode minus `−` for
    negatives and `~` prefixes on estimated times across tiles and sentences; `slowestScreen` stays ordered by highest median
    while lower-median `Sometimes slow` screens are returned in `sometimesSlowScreens` (with `timeToReadyEvidence` and
    `isEstimated`) and named in the headline; OK-screen headlines describe typical visits and name slower visits (`>= 1.0 s`)
    rather than claiming every visit was OK, while noting untimed visits accurately; Compare causes only include steps that
    moved in the same direction as the screen (separating offsetting changes), late-frame comparison requires at least
    `1,000` frames per side, and comparison headlines and driver headings name the main screen (softened with `probably` and
    `Probably faster`/`Probably slower` for estimated timings).
  - **Store and API** (`#152`): loopback `/api/reports/*` (list, read with analysis, visit detail, rename, keep,
    delete, export, import) behind the dashboard's Host/Origin checks, an `X-Lionscope-Report: 1` mutation header,
    streaming `8 MiB` / `64 KiB` body caps and `10 s` body timeouts (store, header and import validator ported from
    closed PR `#143`). The session still recording is read-only. Imports are validated, filtered again like a
    recording (labels and URLs, plus credential masking of the header's title, version name, SDK version and device
    model), given a fresh id and checked against the store quota. Two `8 MiB` caps apply: one to the uploaded
    file and one to the stored JSONL under its server id. Parsing, validation, filtering and the size check under
    the shortest possible id run before the shared store queue, so those refusals never wait for it; the store
    scan, id allocation, the exact size check under the server id, quota eviction and the file writes run queued,
    alongside recorder disk writes (the parsing itself still runs on the server's single thread).
  - **Dashboard** (`#153`–`#156`): recorded sessions in a lazy route with a shared System/Light/Dark switch,
    Base UI, `lucide-react` and `uPlot`. **Overview**: headline, five tiles, visits over time against threshold bands, slowest screens,
    findings, and late frames per minute. **Screens**: per-screen table with a bar per visit, "Where the time went"
    waterfall, `MEASURED` / `SUSPECTED` / advice panels, and Show details with TTID/TTFD, Time order and
    Left-heavy flame graphs (`FlameCanvas` and `flameGraph.ts` ported from closed PR `#144`) and a span table.
    **Sessions**: keep, rename, export, import and delete, with an in-page delete confirmation. **Compare**:
    before/after pickers, comparability banner, delta tiles, per-screen verdicts and why-it-changed panels. Every
    view keeps its state in the URL, fits 320–1440 px and passes AA contrast in both themes under the production
    CSP. Return to Live from the shared rail or drawer.
  - **Console framework, tokens, and shell (R11, `#169`)**: adds Tailwind CSS v4, `shadcn/ui` Base UI (`base-nova`)
    primitives under strict `CSPProvider` and a compact `SessionHeader` with recorder status, session picker,
    session information, export menu, shared verdicts, status and evidence labels.
  - **Sessions redesign and imported marker (R16, `#174`)**: moves Sessions onto the Console design (sessions table
    beside a sticky detail panel with top screens, `Compare with`, `Keep` switch, `Export`, collapsible `Everything
recorded about it`, and isolated `Delete this session…` confirmation dialog; storage capacity and next-to-remove
    session plus header `Recorder off` placement and `Import a session`) and adds an optional `importedAt` header marker
    that preserves compatibility with older recordings, exports, and builds.
  - **Show details waterfall and Time per function (R15, `#173`)**: replaces `FlameCanvas`, `flameGraph.ts`, and the
    separate span table in **Show details** with a virtualised multi-thread `VisitWaterfall` (sticky time axis, slow
    branches open first, short siblings grouped, search, thread filter, start/longest order, waiting-path filter,
    inline `StepFacts`, step zoom, and ARIA tree keyboard navigation) plus a collapsible `Time per function` table that
    marks matching steps.
  - **Overview redesign (R13, `#171`)**: rebuilds Reports **Overview** on the Console kit (`ADR 0006`) with the slowest screen first, its hero time, `Where its time goes` breakdown (drawing overlapping waiting steps from `0 s` rather than end-to-end when `overlapWaitingMs > 0`), comparable previous-build delta link, compact App start / Late frames / Other screens summary, one raised `uPlot` canvas panel combining visits and late frames per minute across named zoom ranges, screen/status filters, and a 200-row paged table alternative, slowest-first screen ranking with `~` estimates, and `What to look at first` keeping `Measured` and `Suspected` apart with estimated frame cost on late-frame clusters and startup step popovers.
  - **Screens view redesign (R14, `#172`)**: rebuilds **Screens** (`ScreensTable`, `VisitStrip`, `ScreenDetail`,
    `BreakdownRows`) on the Console tokens without `.r-view`, with search (`Find a screen`), column sorting, keyboard row
    selection synced to `?screen=`, `~`-prefixed estimated timings (including parallel-only claims), R12 timed-visit
    counts, concurrent-step overlap reconciliation (`overlapWaitingMs`), unexplained waiting time (`No step recorded`),
    separated `Measured` and `Suspected` evidence, advice, and the updated **Show details** disclosure subtitle
    (`Every step of one visit, on one time axis`).
  - **Compare view redesign (R17, `#175`)**: rebuilds **Compare** on the Console kit with plain answer-first headlines,
    hero timing delta, compact **App start / Late frames / Same setup** summary, **Every screen, before and after**
    bar-diff table (`VerdictLabel` and inline **These two cannot be compared** reason table), same-direction drivers in
    **What probably drove it** (`Open screen`), collapsible **Show details** (`Every number side by side`), automatic
    exclusion of imported copies from default `Before` selection (while keeping manual selection and `(copy)` badges),
    deleted-session recovery prompts, and URL/reload/keyboard verification.
  - **Legacy Reports kit removal, integration fixes, and docs (R18, `#176`)**: removes `dashboard/src/reports/ui/`,
    `overviewModel.ts`, `tokenDefinitions.ts`, `details/header.tsx`, legacy `--r-*` CSS/tokens, `reportsFixture.css`,
    and `@tanstack/react-table`; excludes imported
    copies from Overview's comparison link, restricts deleted-`After` Compare recovery to newer comparable complete
    non-imported sessions (falling cleanly into `pick_after` when none fits), routes Compare's `onOpenScreen` through
    `ReportsShell` while keeping the fallback test, updates `docs/features/reports.md` (with synthetic screenshots),
    `GLOSSARY.md`, `DESIGN.md`, and `docs/security.md`, and verifies pre-redesign `cd89480` recordings across every
    Console page at `320`–`1440 px` in both themes under the production CSP.
- Default-on method probe scopes, boundary tracing, build-configured thresholds, and session-end hot-package report
  (`#84`, ADR 0005): turns the Gradle plugin's `ProbeClassVisitorFactory` pass on by default in `extended` scope
  (skipping base runtime packages plus `androidx.`, `com.google.android.material.`, `com.google.protobuf.`, and
  `okio.`, with skip lists always winning; probing app/local code, `include` packages, and non-skipped library
  boundary overrides with `Probe.i()/o()` at 2 ms, and non-boundary library methods and `deep` packages with
  `Probe.ci()/co()` at 16 ms); adds `methods.enabled` and per-variant `methods.disabledVariants` (validated against
  `lionscope.variants`, leaving hooks, semantic spans, and probes on all other selected variants active); implements
  `boundary` scope via `BoundaryIndex` over the compile SDK's `bootClasspath` (`android.*` supertypes,
  `androidx.startup.Initializer` including covariant `create(Context)` return types, startup `ContentProvider`s, and
  `Runnable` / `Callable` / `Thread` / `TimerTask`); wires `METHOD_SCOPE`, `APP_THRESHOLD_MS`, `DEEP_THRESHOLD_MS`,
  and `SEMANTIC_THRESHOLD_MS` through `LionscopeBuildInfo` into `TimelineRecorder` (keeping v1 defaults 2 ms /
  16 ms / 1 ms and the 1 ms coarse-clock ticker after reviewing `#76`'s Xiaomi 12T physical-device data); packages
  `assets/lionscope/method-labels.tsv` for all instrumented debug variants and adds a build-time `[Method probes]`
  summary to `instrumentation-report-<variant>.txt`/`.json` (reporting `scope=off` when probes are disabled); adds a
  sender-thread-only session-end **Hot-package report** logged via `Log.i` under tag `Lionscope` with bounded top
  packages, warm-JIT `"at least"` overhead lower bound, and suggested `exclude.add(...)` entries; updates
  `ProbeMethodAdapter` to allocate probe locals without renumbering original slots and skips probing OkHttp's
  `RealCall.getResponseWithInterceptorChain*` when Sentry's Gradle plugin is applied so all 14 compatibility harness
  rows pass in both apply orders; updates `scripts/overhead/run.mjs` so the plain gate baseline links `:lionscope` with
  only the method-probe pass disabled via `methods.disabledVariants` (isolating probe overhead from SDK startup),
  verifies APK probe presence before measuring, and adds a report-only `scripts/overhead/run.mjs --info-noop`
  SDK-startup comparison mode; and records the `#84` threshold review, passing API 36 Decision 12 overhead gate
  (`extended` vs `plain` `−0.5 %` to `+0.2 %`, all 95 % upper bounds `<= +1.2 %`), informational `--info-noop`
  numbers, and live `:sample` verification in
  `docs/verification/probe-scopes-overhead-gate-2026-12-06.md`. See [The SDK](docs/sdk.md) and
  [Known limitations](docs/limitations.md).
- Automatic Room 2.x database registration (`#80`, ADR 0005): registers `RoomBuildHook` in the Gradle plugin's shared
  hook pass to inject an exit hook on `androidx.room.RoomDatabase$Builder.build()` (gated by
  `lionscope.storage.autoRegister`, hooked on Room 2.5–2.8 and runtime-verified on Room 2.7.2, with Room 3
  `androidx.room3` left unhooked and reported in `lionscopeReport<Variant>`); implements `RoomHooks.built(Object)` and
  `RoomAutoRegister` in the debug SDK (keeping Room `compileOnly` and `lionscope-noop` ABI parity) with instance- and
  name-keyed `DatabaseRegistry` deduplication so manual `Lionscope.trackDatabase(name, db)` wins (keeping `lib = null`
  so manual registrations stay writable and never evicted, and shifting colliding auto instances to `#N`), pruning of
  collected/closed auto entries on rebuild, generated names for in-memory (`<ClassName> (in-memory)`) and duplicate
  file/driver databases (`#2`, `#3`), `unsupported:driver` for `SQLiteDriver` (`setDriver`) databases, app-first
  32-database cap with `untracked` overflow count on protocol 16 links (16 on older links), and library database
  attribution (`lib`, `status: ok`, read-only in v1 with `read_only:library` writes); updates the dashboard's Storage
  view with library labels, read-only database/query indicators, and the `N more databases not tracked` notice. See
  [Storage](docs/features/storage.md), [The SDK](docs/sdk.md), and [Known limitations](docs/limitations.md).
- Startup network buffer (`#79`, ADR 0005): buffers cold-start HTTP exchanges from both OkHttp and
  `HttpURLConnection` (`openConnection`, `openConnection(Proxy)`, `openStream`) in app memory before a verified
  profiling session connects — bounded to a 30 s window anchored at process start on API 24+ (falling back to
  buffer start on API 23), at most 256 exchanges and 2 MiB total (oldest evicted first and reported via `dropped`
  on the first flushed startup request), and 64 KiB text bodies under existing body-type, gzip, and
  `excludePackages`/`excludeHosts` rules — with zero-`Context`/zero-I/O process eligibility on API 28+ (and
  provisional buffering confirmed by `LionscopeInitializer` or dropped on 30 s expiry on API 23–27), paced
  multi-chunk delivery at ≤ 50 lines/s sharing headroom with live HTTP traffic, and ordered request/response
  handoff for in-flight exchanges. Flushed with `startup: true` (and `lib`) only into the first verified
  Protocol 16 profiling session (never sent to unverified listeners, inspect-only links, or older servers, and
  dropped proactively when the 30 s window ends), surfaced in the server Network listing (`NetworkStore`,
  `get_network`, `get_network_request`) with pre-session timestamps, linked startup `api` spans with late
  `SpanStore` `ref.http` resolution for paced startup exchanges arriving after `api` spans, and ADR 0004's
  Network bodies permission enforced on startup bodies. See [Network](docs/features/network.md) and
  [Security model](docs/security.md).
- Compose spans and per-composable counts via the composition tracer (`#85`, ADR 0005): installs a runtime-detected
  `CompositionTracer` via `Composer.setTracer` (Compose runtime 1.2.0+, `@InternalComposeTracingApi`, `compileOnly` so
  apps without Compose never load Compose classes, chaining to any previously installed tracer when readable and
  warning once on reflective fallback) in eligible instrumented builds to emit nested `compose` semantic spans at or
  above the 1 ms threshold (allocating span ids lazily with a primitive per-thread stack so sub-threshold events avoid
  the span-ring lock and `Token` allocation, attaching main-thread causal `visit` ids, recovering stale frames after
  aborted compositions without dropping live compositions over 5 s or closing unrelated `Trace` sections, with library
  attribution via `LionscopeLibraries`, startup buffering, and API 29+ `android.os.Trace` sections when
  `Trace.isEnabled()` is true) and track bounded per-composable counts and durations (including sub-threshold calls,
  up to 4 096 distinct composables) merged into per-visit `methodStats` without inflating method-probe `calls` or
  `untracked`. Documents `includeTraceMarkers`, `androidx.compose.runtime:runtime-tracing`, and stale-frame recovery
  limits in [Known limitations](docs/limitations.md) and [The SDK](docs/sdk.md).
- Linked async `api` spans for captured OkHttp exchanges and `api` span hardening (`#108`, ADR 0005): emits an async
  `api` span (`METHOD /path` without host, query or body, `lib`, `ref.http`, `startup`, and `Trace.beginAsyncSection` /
  `endAsyncSection` on API 29+) from `LionscopeOkHttpInterceptor` (covering sync `execute()`, async `enqueue()`,
  Retrofit, nested calls, mocks, failures, bodiless/streaming responses, and metadata-only excluded hosts) alongside
  `HttpURLConnection` while Protocol 16 timeline recording is active; aligns span `startNs` to the exchange start
  (`recording.startNanos`); binds live `api` spans to their session generation so spans finishing after a session change
  are dropped rather than landing in the new session's ring and open live handles (including unclosed OkHttp response
  bodies) are cancelled with their `Trace` async sections closed at session end; registers `TimelineRecorder`'s session
  listener before `NetworkCapture`'s (and forces `startup = false` on live-session spans) so live exchanges welcomed
  inside the 30 s startup window are never flagged `startup: true`; sets `visit` only when a span starts on the main
  thread and omits `visit` on background threads so `SpanStore` and `screenSummary.ts` attribute background `api` spans
  by monotonic interval (`during_visit` / `approximate`); captures the starting thread at `beginSpan` so cross-thread
  finalization (reapers, disconnects, or off-thread body closes) never misattributes `thread`; gates `beginApiSpan` on
  negotiated Protocol 16 during live sessions so v7–v15 exchanges never leak into the v16 startup buffer; fixes the
  `apiSpanName` fallback for malformed URLs whose query string or fragment contains `/`; and documents the 1 ms
  semantic span threshold for short exchanges such as zero-delay mocks or cache hits. See
  [Network](docs/features/network.md) and [Known limitations](docs/limitations.md).
- Automatic AndroidX Navigation 2.7+ tracking (`#81`, ADR 0005): registers `NavControllerConstructorHook` in the Gradle
  plugin's shared hook pass to inject a constructor exit hook on `androidx.navigation.NavController` calling
  `NavHooks.created(Object)`, gated by `lionscope.navigation.autoTrack` and the build-time library table
  (`androidx.navigation:navigation-runtime`, `-android`, or `-jvm` 2.7+; reporting older Navigation versions,
  Navigation 3, and Voyager as unhooked); implements `NavHooks.created(Object)` in the debug SDK (preserving the
  `lionscope-noop` ABI and `compileOnly` Navigation boundary) to defer tracking to the main thread via
  `LionscopeRuntime.trackNavigation` so subclass constructors finish first, covering `rememberNavController()`,
  `NavHostController`, `NavHostFragment`, custom `NavHostController` subclasses, and nested `NavHost`s while
  deduplicating with manual `Lionscope.trackNavigation(...)` calls, verifying host attachment (Compose `NavHost`
  subscription / `NavHostFragment` visibility) so unmounted hoisted controllers never shadow active screens, pruning
  destroyed entries before the 32-controller cap, and ignoring pre-install, non-Activity, or unshown controllers; and
  adds golden bytecode, Navigation TestKit matrix, SDK JVM, and sample emulator verification. See
  [The SDK](docs/sdk.md).
- Semantic bytecode hooks for SupportSQLite, layout inflation, and Glide/Coil image loading (`#82`, ADR 0005):
  registers `SqliteHook`, `InflateHook`, and `ImageHook` in the Gradle plugin's shared hook pass (controlled by
  `lionscope { semantic { sqlite; inflate; images } }`, all enabled by default) and adds runtime ABI handlers
  (`SqliteHooks`, `InflateHooks`, `ImageHooks`) with `lionscope-noop` parity (`NoopParityTest`), main-thread-only
  causal `visit` stamping (omitting `visit` on background threads), start-thread capture, and session-generation /
  startup-epoch cancellation matching `api` spans:
  - **SupportSQLite (`db` spans):** entry-and-exit hooks (with catch-all-last exception handling) on
    `FrameworkSQLiteDatabase` (`query(SupportSQLiteQuery[, CancellationSignal])`, `execSQL`, `insert`, plus
    `compileStatement` return observation) and `FrameworkSQLiteStatement` (`execute`, `executeUpdateDelete`,
    `executeInsert`, `simpleQueryForLong`, `simpleQueryForString`) emit `db` spans with SQL comments stripped and both
    single-quoted and double-quoted SQL tokens (plus `X'...'` hex blobs) replaced by `?` before 256-char truncation
    while keeping `` `backtick` `` / `[bracket]` identifiers and numeric literals intact, plus free-text redaction, lazy
    post-threshold caller library attribution, and suppression of Lionscope's own Storage Inspector and Query Console
    statements while preserving Room first-open `onCreate`/migration/`onOpen` callbacks (coexisting with Sentry SQLite
    instrumentation in both apply orders with zero D8 warnings).
  - **Layout inflation (`inflate` spans):** `INVOKEVIRTUAL` call-site rewrites on `LayoutInflater.inflate` (all 4
    overloads) and `Activity.setContentView` (all 3 overloads, subtype-resolved via `ClassContext`, skipping
    `INVOKESPECIAL` `super.*` calls and non-`Activity` owners such as `Dialog`) complement the API 29+ `Factory2`
    tracker across API 23+, background inflaters, and plain Activities with nested parent chaining and lazy
    post-threshold caller library attribution.
  - **Image loading (`image` spans):** callee hooks on `com.bumptech.glide.GlideBuilder.build(...)` and
    `com.bumptech.glide.request.SingleRequest` (`experimentalNotifyRequestStarted` and `cancel()`, supporting Glide
    4.13+ with safe no-span degradation on 4.11/4.12 and exact `(request, target)` identity pairing across concurrent,
    cleared/paused, restarted, and `COMPLETE` cache-hit paths), `coil.ImageLoader$Builder.build()` (Coil 2.x), and
    `coil3.ImageLoader$Builder.build()` (Coil 3.x) compose with existing app listeners without mutating builders or
    adding runtime SDK dependencies (`compileOnly`, lazily loaded), emitting async `image` spans (excluded from
    same-thread parent inference and Compose lazy/eager stack chaining) with redacted source, target/resource
    dimensions, data source / error / cancel status, and API 29+ async `Trace` sections for Coil (cancelled
    automatically on session end/change with live-state eligibility checks immune to out-of-order notifications).
    See [The SDK](docs/sdk.md) and [Known limitations](docs/limitations.md).
- Automatic `HttpURLConnection` / `HttpsURLConnection` network capture and network exclusions (`#78`, ADR 0005):
  `UrlConnectionHook` in `io.github.risyadul.lionscope` rewrites `URL.openConnection()`, `URL.openConnection(Proxy)`
  and `URL.openStream()` call sites (including `kotlin.io`, with per-method switches and a 1-instruction lookahead
  that avoids double-wrapping sites already instrumented by Firebase Performance or other APM plugins) to
  `io.github.risyadul.lionscope.hooks.UrlHooks` (`openStream` routed through `openConnection` + wrapper +
  `getInputStream`); delegating `HttpURLConnection` / `HttpsURLConnection` wrappers in `lionscope` preserve
  HTTPS-only methods, fixed-length and chunked streaming modes, leave non-HTTP URLs (`file:`, `jar:`, `content:`)
  untouched, tee bodies up to 64 KiB under the existing body/redaction/original-values policy, record failures
  behind non-throwing header accessors, finalize unclosed streams and headers-only exchanges cleanly via a bounded
  pending tracker (keeping late body reads open for up to 15 s while a lazy daemon `ReferenceQueue` reaper drains
  GC'd wrappers/streams without further traffic and still-reachable headers-only exchanges finalize after 15 s with
  headers timing and `text = null` while the session is live, cap eviction prioritizes idle exchanges first, abandoned
  opened streams end at their last-read timestamp, and session end clears remaining pending exchanges locally so `api`
  spans never leak, though exchanges still pending when the session stops may not reach the server), attribute `lib` and emit linked `api` semantic
  spans on Protocol 16, and enforce `lionscope { network { excludePackages(...); excludeHosts(...) } }` across
  both `HttpURLConnection` and OkHttp (builder-site client marking for OkHttp package exclusions, call-site
  skipping for `HttpURLConnection`, and metadata-only host exclusions with request bodies gated on the original
  host and response bodies gated across redirected hops). See [Network](docs/features/network.md),
  [Security model](docs/security.md), and [Known limitations](docs/limitations.md).
- Method probe injection, ASM safety rules, and on-device method-label resolution (`#83`, ADR 0005): adds a separate
  `ProbeClassVisitorFactory` pass (`InstrumentationScope.ALL`, `COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS`) activated
  opt-in via `lionscope { methods { scope("all") } }` (leaving default `extended` and `boundary` scopes as no-ops
  until `#84` behind the overhead gate), injecting `Probe.i()/o(long, int)` for app and `include` packages and
  `Probe.ci()/co(long, int)` for external libraries and `deep` skipped packages while enforcing constructor
  normal-exit-only, catch-all-last precedence, explicit-monitor skip, optimiser-shape skip, `@Composable` skip,
  trivial/8 000-instruction filters, and `exclude` / Lionscope-own-package guards; packages the cache-safe
  `lionscopeMethodLabels<Variant>` table as `assets/lionscope/method-labels.tsv` only when probes are active
  (`scope("all")`, DEFLATE-compressed by AGP in instrumented debug APKs, absent from default-scope and release APKs)
  alongside `build/outputs/lionscope/<variant>/method-labels.tsv`;
  fills the debug SDK's `MethodLabelResolver` seam with `AssetMethodLabelResolver` loaded lazily on the recorder's
  sender thread with `#<signed-int>` / `unknown` fallback for missing, corrupt, or absent entries; and adds golden
  bytecode, AGP 8.0/8.9/9.5 configuration+build-cache transform matrix, sample + third-party SDK corpus DEX, and API
  28/36 emulator ASM correctness verification. See [The SDK](docs/sdk.md).
- Automatic OkHttp 4.x/5.x network capture (`#77`, ADR 0005): registers `OkHttpInterceptorsHook` in the Gradle plugin's
  shared hook pass to inject an exit hook on `okhttp3.OkHttpClient.interceptors()` gated by `lionscope.network.okhttp`
  and the build-time library table (`com.squareup.okhttp3:okhttp` / `okhttp-android` / `okhttp-jvm` >= 4.x, skipping
  OkHttp 3.x); implements `OkHttpHooks.interceptors(Object, List)` in the debug SDK (preserving the `lionscope-noop`
  ABI) with strip-and-append ordering across `newBuilder()`, deduplication against manual `Lionscope.okHttpInterceptor()`
  application and network interceptors, per-client weak-identity caching (safe with OkHttp 5's shared empty list), and
  Protocol 16 `httpRequest.lib` attribution via Retrofit's `Invocation` tag and bounded stack walk against
  `LionscopeLibraries`; adds AGP 8.0/8.9.1/9.5.3 configuration-cache and build-cache transform matrix tests and Sentry /
  Firebase Performance / New Relic compatibility harness checks. See [Network](docs/features/network.md) and
  [Known limitations](docs/limitations.md).
- Dashboard Perfetto overlays and `.pftrace` export in Profiler's Visit Summary and Wide Span Timeline (`#90`,
  ADR 0005): renders ruler-aligned Perfetto strips above the `main` lane (API 31+ FrameTimeline app vs
  SurfaceFlinger jank, API 29–30 segmented CPU frames + FrameMetrics note, ART GC pills with pause ticks, and
  Main thread state ribbon with roving-tabindex keyboard support), adds Visit Summary sections (Perfetto trace
  card with working **Export `.pftrace`**, loading/error feedback, and visible unfiltered other-process notice on
  both summary and timeline headers, non-red hatched IO wait in the Main thread state bar/table, GC table, and
  API 29–30 slow CPU frame phases), visually distinguishes approximate and truncated findings (`~` values,
  dashed cards, explicit badges — applied consistently across all approximate KPI cards, including SDK-only
  heuristic Time to Ready), and shows quiet optional/unavailable empty states (on-demand Capture/Stop on
  API 29+; SDK-only with capture/export hidden on API 28 and below).
- Perfetto merge into per-screen summaries and timelines plus `.pftrace` export (`#90`, ADR 0005): maps parsed
  Perfetto captures onto screen visits and span timelines via monotonic clock anchors (FrameTimeline
  app-vs-SurfaceFlinger jank on API 31+, CPU frame phase breakdowns next to SDK FrameMetrics on API 29–30,
  clipped main-thread Running/Runnable/Sleeping/IO scheduler states, and ART GC events/waits, with
  `perfetto.approximate`, visit-scoped `truncated`/`truncatedSections` + `perfetto_trace_truncated` note, and
  `cpuFrames.vsyncPeriodEstimated`) while keeping
  SDK-only summaries unchanged when no trace is present; adds `GET /api/system-trace/:id/export.pftrace` appending
  Lionscope `TrackEvent` packets (`BUILTIN_CLOCK_MONOTONIC`, own sequence id, `"Lionscope Screens"` process track,
  and per-thread `"Lionscope"` child tracks skipping `sectioned: true` spans, with Storage read redaction for DB
  labels and unfiltered other-process trace disclosure). See [System traces](docs/features/system-trace.md) and
  [Security model](docs/security.md).
- Dashboard per-screen Visit Summary and Wide Span Timeline inside Profiler (`#88`, ADR 0005): opens **Screens**
  on **Visits** when protocol 16 data exists (with **By screen** one click away), renders Visit Summary (headline,
  time to ready, main-thread blocking, top libraries by self time, network by library, DB, inflation, jank,
  unlinked background work, and truncated/untracked/dropped/overhead notices) in the side panel, and expands a
  reversible **Wide Span Timeline** (thread swimlanes, synchronized span table with keyset paging, kind/thread/3P/
  duration/library/background filters, and docked Span/HTTP inspector linking to contextual Network detail and the
  Network workspace) over Profiler's centre canvas while recording continues.
- Debug SDK recorder for Protocol 16 timelines (`lionscope` and `lionscope-noop`, ADR 0005): static, allocation-free
  `Probe` ABI (`i()`/`o(start, id)` precise `nanoTime()` path, `ci()`/`co(start, id)` lazy coarse-clock path with
  synchronous `nanoTime()` seeding, and `Probe.OFF` entered-while-off sentinel) and pass-through hook ABI stubs
  (`OkHttpHooks`, `UrlHooks`, `RoomHooks`, `NavHooks`) with `lionscope-noop` parity (`NoopParityTest`); 65 536-slot
  lock-free method table (75 % load stop with `untracked`/`truncated`) and off-main-thread per-visit aggregate diffs;
  8 192-entry span ring with `dropped` tracking, internal semantic-span recording with API 29+ `Trace` sections
  (`api`, `image`, `task`, `compose`, `custom`), and encode-time `MethodLabelResolver` seam (`#<id>` / `unknown`
  fallback); zero-`Context`, zero-I/O process eligibility and 30 s startup buffer gated on verified Protocol 16
  profiling sessions; warm-JIT overhead calibration (`probeNsPerCall`); monotonic screen `visit` ids and `monoNs`;
  and shared resolved/unresolved encoder fixtures (`protocol/fixtures/recorder-messages.ndjson`). See
  [The SDK](docs/sdk.md).
- Device and dashboard wire protocol 16 (ADR 0005, wire contract, validators, Kotlin encoders/negotiation, and
  golden fixtures; server stores and dashboard/MCP views follow in later changes): adds `spans`, `methodStats`
  (with `truncated` and optional `calls`, `probeNsPerCall`, `untracked`), and the server-to-dashboard `screens`
  resync message, `screen.visit` and `screen.monoNs`,
  `{monoNs, wallMs}` clock anchors on `hello`, `heartbeat` and `spans`, optional `lib` and `startup` fields on
  `httpRequest`, and Storage database `lib`, `auto`, `untracked`, a 32-database cap on protocol 16 links (16 below),
  and `library` as a table read-only reason on protocol 16 (`unsupported:library` on older links).
- Gradle plugin library table, shared hook pass, and build report (`io.github.risyadul.lionscope`): cacheable
  `lionscopeLibraries<Variant>` task generating `io.github.risyadul.lionscope.internal.LionscopeLibraries` and
  `libraries.json`, cacheable `lionscopeBuildInfo<Variant>` generating `LionscopeBuildInfo` with the merged manifest's
  main process name, cache-safe `lionscopeMethodLabels<Variant>` id → label table (`method-labels.tsv`), shared hook
  `AsmClassVisitorFactory` (separate from method probes, excluding Lionscope's own SDK packages) with exit-hook and
  call-site ASM helpers and a golden-bytecode test harness, and cacheable `lionscopeReport<Variant>` build report
  (hook counts, missed APM call sites, and unhooked libraries such as OkHttp 3 and Room 3). See
  [The SDK](docs/sdk.md).
- Gradle plugin skeleton `io.github.risyadul.lionscope` (`android-sdk/lionscope-gradle-plugin`) for Android application
  modules (AGP 8.0+): debuggable variant selection and name validation, strict version-matched `lionscope` /
  `lionscope-noop` dependency wiring (with `addDependencies` opt-out and missing-JitPack resolution error),
  merged-manifest `LionscopeInitializer` removal warning on every build, `lionscopeCheck<Variant>` (APK) and
  `lionscopeCheck<Variant>Bundle` (AAB) release safety verification on `assemble<Variant>` and `bundle<Variant>`, the
  `lionscope {}` DSL with `-Plionscope.enabled=false` per-build off switch, and Gradle Plugin Portal publishing
  configuration (no bytecode transformations yet). See [The SDK](docs/sdk.md).
- Per-screen-visit summary engine (`protocol/src/insights/screenSummary.ts`, ADR 0005): pure, dependency-free
  summary helper shared by the dashboard and MCP covering time to ready (`Lionscope.reportFullyDrawn()`,
  `Activity.reportFullyDrawn`, and an approximate settle heuristic), main-thread blocking, top libraries by
  main-thread span self time, network by library with third-party marking, DB, inflation, jank (with API 29–30
  and emulator notes), optional Perfetto GC/thread-state enrichment, and instrumentation overhead lower-bound
  notes, working on both protocol 16 and pre-protocol-16 SDK streams without requiring Perfetto.
- Server stores and clock mapping for Protocol 16 timelines (ADR 0005): `SpanStore` (50 000 spans, 16 MB),
  `MethodStatsStore` (500 visits × top 200 rows, 4 MB, replaced per visit), screen-visit records inside the
  10-minute window, reference-counted interned label and library tables (app vs AndroidX vs third-party display
  classification), `{monoNs, wallMs}` clock-anchor mapping (flagging messages without `monoNs` as `approximate`),
  and Protocol 16 library labels (`lib`, `startup`, `auto`, `untracked`) surfaced through Network and Storage.
- MCP, CLI, and HTTP reads for per-screen summaries and timelines (ADR 0005): `GET /api/screens/visits`,
  `GET /api/screens/visits/:id/summary`, and paged `GET /api/screens/visits/:id/timeline`; MCP/CLI read tools
  `get_screen_summary` and `get_screen_timeline` (usable via `lionscope query screen-summary` /
  `screen-timeline`); and `recentVisits` headlines in `get_summary`. Reads need no new permission; optional HTTP
  bodies inside them follow the Network bodies permission and database span labels follow Storage read.
- Perfetto system trace capture on Android 10+ (API 29+, ADR 0005): server-owned binary `TraceConfig` encoded with
  `protobufjs` (7.6.6) from vendored Perfetto v59.1 config protos, pre-flight `traced` check with typed
  `traced_disabled` error (never setting `persist.traced.enable`), API gating (API 31+ with FrameTimeline; API
  29–30 with SDK FrameMetrics jank and no app-against-system attribution; API 28 and below unsupported), adb
  start/stop waiting for `/proc/<pid>` to exit before pulling the fixed `/data/misc/perfetto-traces/lionscope.pftrace`
  file (deleted on API 30+, shrunk on API 29), pinned SHA-256-verified `trace_processor_shell` v59.1 resolver
  downloading only after one-time user confirmation (`lionscope trace-processor install` or settings-guarded HTTP
  endpoint; `LIONSCOPE_TRACE_PROCESSOR` override), one-shot version-tolerant PerfettoSQL queries, bounded
  `SystemTraceStore` (3 captures / 256 MB on disk / 8 MB parsed rows in memory), HTTP endpoints
  (`/api/system-trace`), and `capture_system_trace` / `get_system_trace` MCP tools. See
  [System traces](docs/features/system-trace.md).
- Bytecode-plugin compatibility harness (`android-sdk/lionscope-gradle-plugin` TestKit matrix and opt-in
  debug-only `-PsampleCompatPlugins` / `-PsampleCompatOrder` mode on `:sample`): tests
  `io.github.risyadul.lionscope` with Firebase Performance Monitoring, Sentry Android Gradle plugin, Hilt,
  kotlinx-serialization and Parcelize, JaCoCo, and New Relic Android Agent alone and all together in both apply
  orders (`lionscope-first` and `other-first`), records and asserts AGP's `TransformClassesWithAsmTask` visitor
  order, runtime bytecode order, and post-ASM New Relic/JaCoCo pipeline order, keeps all uploads disabled with
  non-routable dummy configs, runs the all-together smoke suite in the `Android SDK` CI job and the full 14-row
  matrix plus `:sample` builds in a manual workflow (`.github/workflows/plugin-compat.yml`), and records baseline
  results in [Bytecode-plugin compatibility harness, 5 December 2026](docs/verification/plugin-compat-harness-2026-12-05.md).
- Overhead harness under `scripts/overhead/` (`measure.mjs`, `analyze.mjs`, `phases.mjs`, `run.mjs`), porting the
  ADR 0005 spike measurement loop, bootstrap/permutation/Mann-Whitney U statistics (with the `[0, 1]` p-value clamp),
  phase split, and Confirmed Decision 12 gate rule (`0` pass, `1` fail, `2` review) to Node, along with
  forward-wired `overheadPlain`/`overheadExtended`/`overheadBoundary`/`overheadAll` sample build types (no
  method-timing probe bytecode transforms yet until the probe-injection issues land), nonce-tagged sample readiness
  marks, and a manual-trigger `.github/workflows/overhead.yml` workflow. See
  [Development](docs/development.md#overhead-harness).

### Changed

- **Reports** (#208). Overview now pairs the visit timeline with screen rankings and separates measured
  and suspected bottlenecks. Screens and Sessions give the selection its own panel. Compare shows
  paired readings beside each eligible change and keeps changed steps next to the screen table.

- Reports R20 (#191) replaces the Console sidebar with horizontal navigation, visual timing summaries,
  screen wait bars and a shareable visit waterfall. Sessions shows storage and slow-visit meters.
  Compare pairs screen timings with signed deltas and changed-step evidence. Existing recordings still load.

- Server and dashboard: upgrade a pre-welcome placeholder visit (and lower its open screen span's start when a
  single-screen startup replay begins earlier) when the Protocol 16 visit id arrives, discard both the placeholder
  visit and its open screen span on a multi-screen startup replay, broadcast an authoritative `screens` resync on both
  single-screen start lowering and multi-screen placeholder discard so connected dashboards stay aligned and refresh
  visit summaries without resetting live metric buffers, and clamp screen starts so they never precede the previous
  closed visit's end.

### Fixed

- **Obsidian Signal** (#209). Escape in Find source now preserves the open Storage row editor.
  Workspace arrows follow filtered results and Space selects a Live view. APK uploads reject empty,
  oversized or non-APK files before sending them. Inspector and Network improve selected text contrast
  and phone input sizing. Reports uses consistent corners for empty and error cards.

- Reports R21 (#193) keeps long screen names clear of comparison bars, aligns ranking bars with typical
  times, distinguishes startup types and makes signed estimates easier to read. Visit details fit more
  thread and timing information, and Sessions makes partial capture details easier to find.

- Reports recorder and analysis end-to-end fixes (R19, `#187`):
  - Track every closed visit in Show details slot selection and write a minimal detail record with `noStepsReason`
    (`app_stopped`, `session_stopped`, or `no_steps_recorded`) when a visit closes without trace spans, rendering a
    plain-language empty state in Show details when steps are absent.
  - Keep the initial `median` slot alias on an exact two-visit tie in `selectDetailSlotsForVisit`, rank Show details
    `slowest` and `median` slots by `timeToReadyMs` among timed visits in both the live recorder and reader (matching
    `Screens` and falling back to visit duration only when a screen has no timed visits), and resolve slots on read
    and export/import so sessions already on disk (including `cd89480` builds) resolve accurately while preserving
    single-slot records.
  - Defer `frames`, `breakdown`, `stalls`, and `inflates` sample collection until delayed visit release after the `2 s`
    late-span grace window while bounding sample rings (`2,048` entries) and pruning at the earliest open or delayed
    visit start, and add the matching `sdk_breakdown` readiness fallback before first-frame fallback.
  - Align recorded visit and bucket `late` frame counts strictly with live `get_summary` `jankCount` while counting
    `frozen` (`>= 700 ms`) independently up to `total`.
  - Compute `detectLateFrameClusters` rates over covered minute duration, require at least `60 s` of covered baseline
    before flagging clusters, merge screens sharing identical opening minutes into one `SUSPECTED` finding naming all
    covered screens (keeping per-screen suspected claims), and avoid rendering startup steps on multi-screen clusters.
- Method-label asset truncation on large apps (`#126`): compacts `assets/lionscope/method-labels.tsv` to deterministic
  `v2` TSV with interned library, package, and class tables, drops parameter descriptors when a method name is not
  overloaded among probed methods in its class (keeping full descriptors on overloads), orders rows by retention
  priority (app methods, then precise-probed library methods, then coarse-probed library methods), keeps the interned
  representation in `AssetMethodLabelResolver` with a 32 Mi-char retained budget so a full 250 000-method table fits
  cleanly in memory while still reading legacy `v1` files, enforces priority eviction (coarse library before precise
  library before app) under both entry and character budgets when truncated, and flags truncation/unresolved labels in
  the session-end hot-package report (`labelTable=truncated`) and per-screen summary notes (`method_labels_unresolved`).
- Per-screen summary and SDK spans (`#127`): propagate the optional `async: true` flag on Protocol 16 `spans` messages
  for asynchronous spans (`GlideImageTracker`, `Coil2ImageTracker`, `Coil3ImageTracker`, worker-thread `ApiSpanTracker`,
  and any caller recording with `async = true`), exclude non-blocking main-thread async spans (including legacy pre-flag
  `kind: "image"` spans) from main-thread `selfMs`, `topLibraries`, `mainThreadBlocked`, and main-thread DB counts while
  keeping blocking main-thread HTTP (`kind: "api"` on `main`) and worker-thread nested child subtraction intact, surface
  non-HTTP async spans in `get_screen_summary.asyncWork` (and the dashboard Visit Summary, without double counting them
  in `backgroundWork`) with merged `wallMs`, summed `totalDurationMs`, and per-library totals.

## [0.14.0] - 2026-12-03

### Added

- App startup profiling for cold, warm and hot launches (TTID and TTFD): works in ADB-only mode (`am start -W`
  `LaunchState`/`TotalTime`/`ThisTime`/`WaitTime`, `ActivityTaskManager`/`ActivityManager` `Displayed` and `Fully drawn`
  logcat lines, and process starts) and adds an in-app phase breakdown (`process_init`, `content_providers`,
  `application_on_create`, `providers_and_app`, `activity_launch`, `activity_on_create`, `first_frame`,
  `to_fully_drawn`), custom milestones
  (`Lionscope.markStartupMilestone()`), optional `Lionscope.reportFullyDrawn()` (with `lionscope-noop` parity), and
  API 35+ `ApplicationStartInfo` support when the debug SDK connects on negotiated device protocol 15. Older device
  protocol links keep working with ADB-only capture.
- Profiler timeline TTID/TTFD markers, a **Startup** side tab comparing Cold/Warm/Hot/Unknown medians with phase
  breakdowns and correlated stalls/inflations, and the `get_app_startup` MCP/CLI tool (`lionscope query app-startup`).
  See [App startup](docs/features/startup.md).
- Emulator H.264 screen mirroring: when a working host `ffmpeg` H.264 encoder (zero-latency `h264_nvenc` or
  `libx264` first, then `h264_qsv`, `h264_vaapi`, or `h264_videotoolbox`; configurable via `LIONSCOPE_FFMPEG`) and
  browser WebCodecs are available, the server streams `RGBA8888` frames from `EmulatorController.streamScreenshot`,
  encodes H.264 on the host with zero guest-side encoding overhead, and sends Annex B access units over
  `/ws/screen` (with `?codec=auto|png|h264`). Automatically falls back to gRPC `PNG` when no working host
  encoder or WebCodecs support is available or if runtime encoding/decoding fails. See
  [Operating a device](docs/features/device.md).
- Physical-device stream presets and wireless resilience: selectable **Standard** (60 fps, default bitrate),
  **Wi-Fi** (30 fps, 2 Mbps), and **Low** (15 fps, 1 Mbps) scrcpy stream presets in the Device column (USB phones
  keep **Standard** by default, Wi-Fi phones start at **Wi-Fi**, and each remembers its own choice), validated
  `max_fps` and `video_bit_rate` in `scrcpyServerArgs`, automatic leftover scrcpy/forward cleanup and clear
  reconnect feedback on Wi-Fi drops, and documentation for battery screen-sleep behavior over Wi-Fi.
- USB → Wi-Fi handoff: **Use Wi-Fi** button beside the device picker for ready USB phones (with a confirmation
  dialog noting that port 5555 stays open until reboot) and `enable_wireless_adb` agent tool to read the phone's
  Wi-Fi IP, run `adb tcpip 5555`, and connect wirelessly.
- Wireless QR pairing and mDNS discovery: **Pair with QR** generates an ephemeral
  `WIFI:T:ADB;S:<name>;P:<password>;;` QR code (using `uqr`), polls `adb mdns services` for the matching
  `_adb-tls-pairing._tcp` service, pairs, and connects automatically; the **Connect** tab lists discovered
  `_adb-tls-connect._tcp` wireless devices for one-click connection.
- Android 11+ wireless pairing by 6-digit code: **Pair with code** tab in the dashboard Wireless dialog and
  `pair_device` agent tool (`adb pair`), followed by automatic connection via an explicit connect port or mDNS
  (`_adb-tls-connect._tcp`) discovery, or pre-filled fallback to the Connect tab when the separate connect port is
  needed. Pairing codes are redacted in `describeArgs`, scrubbed from errors, and never stored, logged, or echoed.
- Wireless ADB connect and disconnect: connect physical Android devices by `host:port` (IPv4, bracketed IPv6, or
  hostname) or mDNS serial from the dashboard's **Connect wireless device** dialog (with a warning for public IP
  addresses) or the `connect_device` / `disconnect_device` agent tools (restricted to private/LAN, link-local, IPv6
  ULA, Tailscale, mDNS serials, or a `host:port` connected from the dashboard in the current server run). The device
  picker shows **USB** / **Wi-Fi** transport badges and a **Disconnect** action for wireless devices.
- Deterministic E2E reproduce and verify tools for MCP and `lionscope query`:
  - App setup: `open_deep_link`, `list_app_permissions`, `set_app_permissions`, `clear_app_data`, and `install_apk`
    (with symlink rejection and descriptor-backed staging).
  - Device environment: `set_orientation`, `set_display_options` (dark mode where `cmd uimode night` is supported,
    and font scale), and `restore_device_settings` with automatic restore on `stop_session` and server close.
  - Synchronization: `wait_for_network`, `wait_for_screen`, and `wait_for_idle`.
  - Gestures and verification: `long_press_element`, `drag`, `pinch` (two-finger zoom over active scrcpy or emulator
    mirroring), `diff_ui_tree`, `diff_screenshot`, and `get_notifications` (session target package only, redacted like
    logcat).
- Sample app hooks for E2E verification (`lionscope://detail/<id>` deep link and a test notification button).

### Changed

- Device serials are validated more strictly before they reach adb: serials starting with `-`, hostnames with
  underscores or trailing hyphens, and zero-padded IPv4 octets or ports (for example `my_host:5555` or
  `192.168.001.5:5555`) are no longer listed. Connect such a device by its canonical IP address instead.
- `enable_wireless_adb` is marked destructive in its MCP annotations, so clients that confirm destructive tools
  ask before an agent opens the phone's adb TCP/IP port.
- `stop_session` and `shutdown_emulator` restore orientation, dark mode and font scale changed by the agent before
  they finish. `shutdown_emulator` refuses to shut down when that restore fails unless `force: true` is passed; the
  dashboard's **Shutdown** button restores on a best-effort basis and shuts down anyway.
- `screenshot` keeps a baseline for `diff_screenshot`, and agent tool calls are cancelled when the MCP or HTTP client
  disconnects.
- The Lionscope agent skill is split into a short `SKILL.md` (calling Lionscope, the first steps, permissions and
  safety) and per-area references under `skills/lionscope/references/`, so an agent loads only what its task needs.
  The skill now also covers StrictMode (`get_strictmode`), the SDK options (`set_sdk_options`), view hierarchy depth
  (`get_view_tree`), emulators, Wi-Fi pairing and connections, and a laggy mirror. Copy the whole folder when
  installing it by hand.

## [0.13.0] - 2026-11-17

### Added

- SQL tools for MCP and CLI: `query_storage_sql` for SELECT/WITH reads and `execute_storage_sql` for explicit
  INSERT/UPDATE/DELETE. They reuse the dashboard's registered Room query path, target binding, limits and
  consent checks. Storage mutations are never automatically replayed by MCP reconnection.

- CLI background lifecycle with `start`, `stop`, `status`, bounded log tails and `logs --follow`. Private
  per-instance control keys verify ownership for graceful shutdown; stale state never authorizes a PID kill.

- Copy cURL replays complete Network captures with literal shell quoting, original auth headers and body text;
  incomplete and legacy captures explain why copying is unavailable.

- Dashboard design contract in `DESIGN.md`, with Chromium layout regressions for Storage controls, source
  navigation, metric warning labels and device mirror defaults. CI retains screenshots and browser reports.

- Database Query workbench with a SQL editor, database selector, session-only history, keyboard execution and
  paginated result grids. Device protocol 13 supports SELECT/WITH and explicit INSERT/UPDATE/DELETE through the
  registered Room transaction; mutations require write consent, report affected rows and preserve late outcomes
  without automatic retries or undo.

- Storage inspector (SDK 0.13.0): the profiled app's SharedPreferences and the Room databases it registers with
  `Lionscope.trackDatabase(name, db)` (the no-op artifact has it too), read and edited live from the dashboard's
  **Storage** workspace or AI agents (`list_storage`, `read_storage`, `write_storage`, `get_storage_audit`). Read/write
  permissions start enabled and can be disabled live; access needs a profiling session's proven link. Room reads
  and edits go through the app's own transaction, never a second connection, one request at a
  time off the main thread; edits are compare-and-set updates of existing values and deletes by primary key, with
  undo on the same link. Device protocol 12 exposes original values, including credentials, and supports atomic
  row edits including primary keys; older negotiated links retain v11 redaction. Technical read-only boundaries
  and database constraints remain. Paging cursors are opaque tokens and an audit without values records every edit. Runtime-verified on API 28 with Room 2.7.2 only. See
  [Storage](docs/features/storage.md).

### Changed

- **Breaking:** all four debugging permissions start enabled: agent device control, Network bodies for agents,
  Storage read and Storage write. Dashboard Permissions and `lionscope permissions` change them without
  restarting, saving choices locally per server port. New `--disable-*` flags and existing `--allow-*` aliases
  also update a running server. Storage read-off disables writes; enabling writes enables reads. MCP/CLI
  clients cannot override disabled server settings. Already running actions may finish.

- **Breaking:** `lionscope` now starts in the background and returns the terminal. Use `--foreground` for the
  previous attached-server behavior. Development scripts and MCP stdio retain their existing lifecycle.

- **Breaking:** Network capture on negotiated device protocol 14 preserves original debug data, including auth
  headers, URL credentials, request/response text and failure messages. Older negotiated links retain credential
  redaction. Capture bounds, link proof and the configurable Network bodies permission remain enforced.

- Dashboard navigation uses five workspaces in a labeled sidebar: Profiler, Layout Inspector, Network, Storage
  and Device. Profiler retains Screens, Stalls, Layouts and Saved State, plus contextual request details; Network
  and Storage use dedicated workspaces with the mirror initially shown and independent hide/show choices.
- Storage adds per-row drafts with Apply/Discard, primary-key identity handoff, conditional Revert row edit,
  dashboard BLOB/string-set editing, and draft preservation across workspace switches on the same SDK link.

- The README is now an overview (what Lionscope is, requirements, quick start, adding the SDK). The rest moved to
  pages under `docs/` with its text unchanged (only links, heading levels and one cross-reference adjusted): the
  dashboard tour and one page per feature, the SDK, AI agents, architecture, security model, known limitations,
  configuration and development, indexed in `docs/README.md`. Each moved README section keeps its heading with a
  link, so old links such as `#use-with-ai-agents` still land.
- The dashboard's Device view links to `docs/agents.md` for setting up other AI clients, and the State tab's
  Saved-state tracking tooltip points to the docs, instead of the README.
- CI runs `npm run docs:check`: relative links, images and anchors in the README and `docs/`, and Lionscope GitHub
  URLs in the sources, must resolve.

### Fixed

- Profiler readouts reflow by their panel width, and warning labels wrap inside their own metric instead of
  overlapping adjacent panels.

- Storage sources use separate preference/database groups and indented table lists, with row separators,
  single-line names, full-name tooltips and read-only indicators.

- The Query database selector reuses the dashboard's inset chevron and reserves room for long database names.

- Database row draft inputs keep their intended single-line height instead of inheriting a 120 px flex basis
  from the horizontal preference editor.

- Storage Query uses compact desktop controls, table rows and editor spacing while keeping 44 px controls on
  touch devices. Results fill the remaining workbench height instead of stopping at 55% of the viewport.

- Storage: rows with nullable, incomplete, redacted or non-unique primary keys open their own read-only sheet,
  without duplicate row identities or implicit rowid writes. A successful refresh that no longer contains the
  open row or prefs key closes its sheet and discards its draft, so a reused key cannot revive an old edit;
  failed reads preserve the draft.

## [0.12.0] - 2026-11-02

### Added

- Emulator frame rate cap: a ≤15 / ≤30 / ≤60 fps picker under the mirrored emulator screen, plus **Other…** for
  a custom whole number from 5 to 60 (30 by default, remembered per browser), sent as `fps` on the screen socket URL and
  `setFpsCap` on a live socket, where it applies at once without restarting the stream. The dashboard clamps a
  custom number into 5–60 (and rounds a fraction) with a note; the server takes only whole numbers 5–60: any other
  `fps` in the URL is refused with HTTP 400, any other `setFpsCap` is ignored like other invalid input. A broken or
  out-of-range remembered cap falls back to 30. Physical devices (scrcpy) keep their own pacing and show no picker.
- TransactionTooLarge failures without the SDK: the server reads JavaBinder's `!!! FAILED BINDER TRANSACTION !!!`
  line of the app's process and the crash caused by `TransactionTooLargeException` from logcat, joins a line and its
  crash within 3 s, and shows each failure as a **TOO LARGE n KB** timeline marker and in the new **State** tab.
  `get_crashes` adds `transactionTooLarge` (parcel size, failed call) to such a crash.
- Saved-state profiler (SDK 0.12.0+, device protocol v10): each Activity's saved state is measured once the save is
  complete (API 29+ `onActivityPostSaveInstanceState`, API 23-28 a post from `onActivitySaveInstanceState`), so keys
  added after `super.onSaveInstanceState()` and all Fragment state count. From 64 KB the report lists the largest
  keys down through nested and child fragments (at most 30, 12 levels), each Fragment's state named by its class,
  and its own main-thread cost. Sizes, keys and class names only, never values; the app's bundle is not changed.
  Shown in the State tab (largest first, with keys) and as **STATE n KB** markers from 64 KB. A failure is joined
  with the newest report of the same process at or before it (a late report replaces an older one). Keys are
  redacted like captured HTTP text on the device and the server (URL query values, sensitive `name=value` pairs).
- Agent tool `get_saved_state` (read): TransactionTooLarge failures (without the SDK too) and the largest
  saved-state reports with their Fragments and keys; filters by time, marker and size.
- SDK option `savedStateTracking` (on by default; `set_sdk_options`, the State tab's **Saved-state tracking**
  switch): turns the measurement off and back on.
- Saved states per Activity: the SDK numbers each Activity object (`savedState.instanceId`) and sends the live ones
  (`liveActivities`, at most 4 a second, after each connect too); an Activity recreated by a configuration change
  continues the one it replaced. The State tab lists **Live** Activities with their trend (`125 → 163 KB · 3 saves`,
  largest or latest first) and their saves, finished ones under **Closed**; reports of a pre-release SDK under
  **Unattributed**. `get_saved_state` adds `instances` (per Activity: saves, first and last size, state), `pid` and
  `sdkInstanceId` to each report, and keeps each failure's whole `report` all session (1 MB in all).

### Changed

- Emulator mirroring paces its PNG stream with backpressure on the gRPC stream itself: the stream is paused after
  every frame and resumed once the cap's interval has passed and the socket has sent everything, reading at most one
  frame ahead, so the emulator no longer encodes frames that are thrown away. A frame that arrives while the socket
  is busy waits (the newest replaces it) instead of being dropped, so the settled screen always arrives after a
  scroll or animation. Measured on a Pixel 9 AVD (API 36) scrolling at 540 px: 30 fps uses ~20 Mbit/s instead of
  ~41 at 60 fps, and the emulator's CPU drops accordingly.
- Device and dashboard protocol 10. Older SDKs keep working (no saved-state reports); a 0.12.0 SDK on an older
  server does not measure.

### Fixed

- Android SDK: on a link without the link proof (the link key could not be handed to the app over adb, `status`
  `sdk.network` `unverified`; or the app holds a different key), the SDK dropped every message of device protocol v7
  and later, not only the network ones. A live edit it refused as `unauthenticated` was never answered, so the
  server waited for it to time out, and saved-state reports never arrived. Messages of v7 and later now need the
  link proof unless their type is listed as safe without it (`viewPropertyResult`, `savedState`, `liveActivities`);
  HTTP capture, mocks and every type not listed still stay off such a link. The SDK logs a debug line (no payload)
  the first time a link holds a message back, and its count when the link ends.
- Profiling on Android 6.0-7.1 (API 23-25): the server finds the app's processes with `ps` where toybox's `pidof`
  (API 23) ignores its argument and prints every PID, and keeps the valid rows of toolbox's bare `ps` when `ps -A`
  exits 1 (API 24-25), so `list_apps` no longer fails there. Logcat without `-v epoch` and `--pid` (API < 24) is
  followed as `-v threadtime`, dated with the device's clock and zone and filtered by PID on the server; a `since`
  or `resume` point in another year than the device's present one (New Year's Eve) replays the whole retained
  buffer instead of the last 2000 lines, so no line of the gap is lost. The device shell of API < 24 (a PTY that
  echoes) is framed with per-session markers, so its echo and prompt never end up in a command's output.

## [0.11.0] - 2026-10-31

### Added

- Agent tool `mark` (session): names the current moment of the running session, e.g. `run-3` before the third
  repetition of a test. `search_logcat` and `get_crashes` take `sinceMarker` (instead of `since`) and
  `untilMarker`, so lines and crashes can be counted per run without clock math or clearing the device's log
  buffer; a range that ends before it starts is refused. Markers are on the clock logcat lines are timed on (the
  device clock plus the offset measured at the session start); marking a label again moves it, `status` lists the
  newest 20 and a new session starts without any. They are not shown in the dashboard.
- `search_logcat` and `get_crashes` return the resolved time `range`, and `search_logcat` `complete`: false once
  lines of that range have been dropped from the log buffer, so a count taken too late does not read as zero.
- `screenshot` returns `meanLuminance`, `nonBlackRatio`, `dominantRatio` and `blank` of the full-size capture, to
  tell across runs whether a screen rendered or stayed black without comparing images: `blank` means one colour
  covers at least 98% of the pixels, all near-black shades counting as one (a black video area with only status
  bar icons on top, also a sparse page of any colour). The image is unchanged; a capture that can't be decoded
  gets null numbers.
- Agent tool `stop_app` (device control): force-stops an app with `am force-stop`, for a clean run without starting
  it again (`launch_app` with `cold` only stops it to start it). Its unsaved state is lost, unlike pressing HOME.
- `hint` selector for `tap_element`, `type_text`'s `field`, `wait_for` and `scroll_to`: a field's hint (placeholder)
  as `get_ui_tree` lists it. Where the dump has hints, it keeps matching once the field has text, unlike `text` (an
  empty field reports its hint as its text). Where it has none (older Android versions), it matches the text of any
  editable field instead, so it finds an empty field by its hint but not a filled one.
- `type_text` `mode`: `cursor` (the default, as before: text goes in at the caret, which lands where the tap
  landed), `append` (the caret goes to the end of the text first) and `replace` (the field's text is deleted
  first); `replace` with `text: ""` clears the field. Both need a focused text field, read from a new dump before
  any key: the one given as `field` must have taken the focus (one that opens a picker instead gets no key), and
  without `field` the focused one is used. An empty field gets no keys. Android 13+ gets ctrl+End, or ctrl+A and
  Delete (`input keycombination`). Older versions, or a device whose version can't be read, have no ctrl key from
  adb: `append` presses End, which reaches the end of the caret's line only in a multi-line field, and `replace`
  deletes as many characters as the UI tree shows (End then Delete, or Delete and Forward delete around the caret
  when the text has line breaks), so it refuses a password field, whose text the tree hides. In a multi-line field
  whose text wraps without line breaks, part of it may stay (the dump does not say a field is multi-line);
  `matches` then says `false`.
- Agent tool `get_crashes`: the app's crashes since the session started, read from logcat's `crash` buffer (the
  package's process and its `<package>:*` processes, not just the PID being followed), so a crash is kept even when
  the app's own logcat turns over within a minute, when the process died before Lionscope saw its PID (a
  start-and-crash loop), and for the app's other processes (`:remote`). Uncaught Java/Kotlin exceptions
  (`FATAL EXCEPTION`) and native crashes (crash_dump's report: signal, cause, abort message, backtrace), the last 50
  per session, with time, pid, thread, process, exception and message, and the stack (every `Caused by`, the first
  12 frames of each exception). Stored redacted; other apps' crash lines are passed over and never stored.
- `search_logcat` returns `retained` (`entries`, `capacity`, `oldest`, `newest`): how far back the log buffer
  reaches, so an empty result can be told apart from lines already dropped.
- Agent tool `run_inputs` (device control): a timed sequence of taps (screenshot pixels, like `tap`), element taps
  (the selectors of `tap_element`), keys (those of `press_key`) and waits, run on the device in one `adb shell`, so
  inputs can be tens of ms apart instead of one tool round trip each (#9). At most 100 steps, 60 s of waits, and 80 s
  for the waits plus 500 ms per input. Every element is resolved from one fresh UI dump and every coordinate mapped
  before the first input is sent: a selector that matches nothing, or several without `nth`, fails the call with
  nothing sent, and a `tap_element` step can only aim at an element on the screen when the call starts. Its
  `tap_element` steps get `tap_element`'s soft keyboard check, against the keyboard as it is when the call starts: an
  element under the keyboard fails the call with nothing sent, unless enough of it shows above a docked keyboard to
  tap there, and a note says when the keyboard could not be located. The result gives each step's end and duration
  as measured by the device's shell clock (`$EPOCHREALTIME`), which show the cost of each `input` on top of the
  waits. A step that fails stops the sequence; a sequence cut short (adb dropped, the time ran out) returns the steps
  that ran with `incomplete`.
- `lionscope query` takes a list or object argument as JSON: `run_inputs --steps '[...]'`, and also `type_text --field
'{"hint":"Email"}'` and `set_network_mock --headers '{...}'`, which before could only be passed in `--json`.
- `tap` and `swipe` take `readBack`: they compare a screenshot from before with one taken 300 ms after a tap or
  500 ms after a swipe (so a fling can settle), leaving out the status and navigation bars (their clock and icons
  change on their own), and return `screenChanged` (four or more 8×8 px squares differ, a 16×16 px area: a
  checkbox) and `changedShare` (how much of the screen differs; a list scrolled by half a screen gives about 0.1).
  A screenshot sees what the UI tree doesn't (a map, a canvas, a game), but anything else that changes on its own
  (a blinking caret, 14 squares on an emulator; an animation; a scroll bar fading out) sets it too, so `false` is
  the reliable signal: on a still Settings screen 60 of 60 comparisons found no square changed, also across a
  clock minute. An app that is black in both screenshots (a secure window) gives `null` with a `note`, as does a
  screenshot after the input that can't be read; one before it that can't be read fails the call before anything
  is sent. Off by default: it adds 1 to 3 s.
- `tap` returns a `warning` when the point is on the soft keyboard (the tap goes to a key, not the app).
- Agent tools for state-restore scenarios (device control). `get_activity_instance`: the activity on screen, the
  identity hash of its Activity object (`dumpsys activity top`) and the app's PID, with `recreated` and
  `processRestarted` compared with the previous call for the same device and app. `set_dont_keep_activities`:
  Developer options' "Don't keep activities", switched the way Settings does (the activity manager's
  `setAlwaysFinish`, from a one-shot run of the UI helper's jar), so it takes effect at once; a plain
  `settings put` of `always_finish_activities` waits for a reboot. `verified` reads the activity manager's flag
  back and checks that the activities in the background were destroyed; if it cannot be switched on, nothing is
  changed. What Lionscope turned on it puts back as it was when the device's profiling session stops or Lionscope
  stops, retrying a failed put-back when the device comes back, and `status` shows it per device
  (`dontKeepActivities`).
  `simulate_process_death`: presses HOME, waits until the app's activity is stopped, kills the process with
  `am kill` (which keeps the task and the saved state, unlike a force-stop), and brings the task back the way
  Recents does (`startActivityFromRecents`, also through the helper's jar); returns the old and new PID, the top
  activity before and after, and whether it was resumed (false, e.g., after a crash while restoring).
  `bring_to_front`: brings an app's task back the same way, without killing it (unlike `launch_app`, which can
  start the launcher activity on top of the task). The activity record formats of Android 7 to 16 are read.

### Changed

- `type_text` reads the field back after typing (from a new dump, about 300 ms later): `field` is the focused field
  as it is now, and `matches` says whether the text arrived: the field contains it and grew by its length since
  the tap. It is `null` when that can't be told: a password field (whose text is never returned), or no `field`
  given and the text found may have been there before. With `field`, `sameField` says whether the focused field is
  the one tapped (also when the keyboard moved it or it was resized, as long as no other field shares its id or
  hint); when it is not (a code field that moves the focus on, a missed tap), its text is left out. When the field can't be read, `field` is `null` and a `note` says why;
  the text is typed all the same.
- `tap_element` reads the tapped element back after the tap: `after` is the element from a new dump (same place,
  package and title), or `null` with a `note` when it moved or is gone (another screen opened, the keyboard moved
  the layout, a list item was removed and the next one took its place). `checked` gives the `before` and `after`
  state of a switch or checkbox, the tapped one or the only one inside a tapped row (a Preference), and
  `screenChanged` whether anything on the screen differs. Content that changes on its own (a timer, a carousel, a
  loading list) sets it too, so `false` is the reliable signal: the tap changed nothing. `element` is still the
  element as it was before the tap. A toggle with an id whose text shows its state (Follow / Following) is found
  again when its checked state changed. This adds about 300 ms plus a dump (a few hundred ms with the UI helper, 1
  to 2 s with `uiautomator`); `readBack: false` skips it.
- The error for a selector without fields names all of them: `Pass text, id, desc or hint to find the element`.

### Fixed

- `get_stalls` and `get_strictmode` report the current SDK link (`sdk.connected`) and, when an empty result comes from
  a session whose in-app SDK never linked, say that zero means "not measured"; `get_strictmode` also says so when
  StrictMode reporting is off. `get_network` names `Lionscope.okHttpInterceptor()` when capture is on but the session
  has not seen a single request.
- `search_logcat` said it searched up to 10 minutes of logcat; the buffer holds the newest 5000 lines (at most 8 MB)
  of those 10 minutes, which an app logging its HTTP traffic fills in well under a minute. The description now says
  so.
- `tap_element` tapped elements under the soft keyboard and reported `tapped: true`, though the tap landed on a key
  (typing a letter into the focused field). The UI dump shows the app's window only, and an app drawn edge to edge
  keeps its elements behind the keyboard, so their bounds looked tappable. `tap_element` now reads the keyboard's
  frame from `dumpsys window` (50 to 150 ms on an emulator) before it taps. It taps the part of the element above a
  docked keyboard when that part is high enough (about 24 dp, or half the element) and no other element that
  takes taps is there (a button bar the app lifted above the keyboard); otherwise nothing is tapped, and the error
  says to hide the keyboard with `press_key back` first. While the keyboard is shown it also takes a new dump
  instead of one up to a second old, which may predate the keyboard's layout change. Other windows on top are not
  checked. Where the keyboard can't be located (dumpsys fails or takes over 1.5 s, or Android before 11), it taps
  as before and a `note` says the check was skipped; so does `tap`.

### Security

- `search_logcat` redacts credentials in log messages before it matches and cuts them: `Authorization`, `Cookie` and
  hyphenated sensitive header lines as HTTP logging prints them (also OkHttp's `{Authorization=[Bearer …]}`),
  `Bearer` values, `Basic` / `Token` values that look like credentials, JWTs with or without `Bearer`, JSON values,
  XML elements and `name=value` pairs of sensitive names (also in bodies logged one line or one 4000-character chunk
  at a time, and PKCE's `code_verifier`), OAuth `code` values (not status codes like `code=500`), values after
  `…password:` or `…secret:`, credential-shaped values after `…token:` or `…api-key:` and after a sensitive name at
  the start of a line (`token: abc123`), and sensitive URL parameters. A query for a credential no longer finds it,
  and the 500-character cut can no longer split a token. Always on; the dashboard's Logcat panel still shows lines as
  logged.

## [0.10.0] - 2026-10-27

### Added

- **Location** in the Device column (the pin in its toolbar), like the Android Studio emulator's Location controls:
  pick a point on an OpenStreetMap map, type coordinates or paste a Google Maps / OpenStreetMap link, save places in
  the browser, Set location and Reset. Emulators get it as their GPS fix (gRPC `setGps`, or `adb emu geo fix`);
  physical devices with Android 12+ get it from test location providers for `gps`, `network` and `fused` (`cmd
location`, refreshed every second; apps see `Location.isMock()`). Phones get their real location back on Reset,
  when the server stops, and after a crash the next time a server sees them. The panel warns when the device's
  location switch is off.
- Agent tools `get_location` (always) and `set_location` / `clear_location` (device control).
- Dashboard protocol 9: `locations` (server → dashboard), `setLocation` and `clearLocation`.

### Changed

- The dashboard's CSP allows images from `https://tile.openstreetmap.org` (the Location panel's map, loaded only
  while it is open). Leaflet 1.9.4 is loaded with the panel, not with the dashboard.

## [0.9.0] - 2026-10-25

This release brings together the work planned as 0.5.2, 0.6.0, 0.7.0, 0.8.0 and 0.9.0, which were never published
separately. Where an entry below names one of those SDK versions, use SDK 0.9.0 (server, npm package and SDK share
one version). The device protocol versions they name (v5 to v9) are unchanged.

### Added

- An agent skill, `skills/lionscope/SKILL.md` (the Agent Skills format, so Claude Code, Codex, OpenCode, Hermes Agent
  and other harnesses that read `SKILL.md` can use it). It has playbooks for a janky screen, a blocked main thread,
  the element picked in the Inspector, the app's requests and mocked error states, and checking a fix, and it works
  through the MCP tools or `npx lionscope query`. A test checks that every tool, argument and value it names
  exists and is valid, and that its versions match the release.
- Claude Code plugins from this repository's marketplace: `lionscope` (the MCP server's read tools and sessions,
  plus the skill) and `lionscope-device-control` (also the device tools), pinned to the released npm version.
- MCP Registry metadata: `mcpName` `io.github.risyadul/lionscope` in the npm package and `server.json`.
- Network inspector (SDK 0.7.0). `Lionscope.okHttpInterceptor()` (in both artifacts; the no-op one passes requests
  on) records the app's OkHttp requests during a profiling session: method, URL, headers, status, timings (to the
  response headers and to the end of the body) and, for text types, up to 64 KB of each body (gzip the app asked
  for itself is unzipped; Brotli and other encodings are flagged). Retrofit and Ktor's OkHttp engine on Android work
  with one `addInterceptor` line; OkHttp 4.x and 5.x are supported (`compileOnly` in the SDK). The response body is
  never read by Lionscope (it copies what the app reads), an SDK error never fails or changes the app's call, and
  outside a session the interceptor is a plain `chain.proceed`. At most 20 requests per second are recorded.
- Redaction on the device and again on the server of credential-looking values in headers, URLs, forms, JSON and XML
  (see Security). Requests stay in the server's memory only (10 minutes, 5000 requests, 32 MB).
- Dashboard **Network** tab: the request list (filter by text, method and status class; mocked, failed and pending
  ones marked), a detail pane (overview, headers, bodies with JSON pretty-printing, timing) and a **Network** lane on
  the timeline (one bar per request, coloured by status; click to open it).
- Mocks: rules (a method or any, an exact, prefix or `*` glob URL pattern, and a response or a timeout / connection
  error, with an optional delay up to 30 s) set from the dashboard, or pre-filled with **Mock this response**. They
  answer matching requests in the app without a network call, belong to the running session, and show as
  **N mocks active** in the top bar of every view; mocked requests are marked and get one `Lionscope` logcat line.
- Agent tools: `get_network` and `get_network_request` (read; bodies only with the new `--allow-network-bodies` flag
  of the server, `lionscope mcp` and `lionscope query`, marked as untrusted data), `set_network_mock` and
  `clear_network_mocks` (with `--allow-device-control`). `status` reports the network capture and the mocks.
- The sample app's network demo (More → Open the network demo) and its local API, `android-sdk/sample/sample-api.mjs`.
- Device protocol v7 (v6 plus the network inspector): SDK → server `httpRequest`, `httpResponse` and `mocksApplied`,
  server → SDK `mocks` and `mock` (flat lines, golden file `protocol/fixtures/gateway-messages.ndjson`). HTTP lines
  may be up to 256 KB, server → SDK lines up to 512 KB. Dashboard protocol 6: `http`, `httpExchange` and
  `networkMocks`; `getHttpExchange`, `setNetworkMock` (up to 1 MB) and `clearNetworkMocks`.

- The Layout Inspector uses the SDK without a profiling session (SDK 0.5.2). While a dashboard shows the Inspector
  for a device, and for 5 minutes after the last Inspect of it (from the dashboard or an agent's `inspect_screen`),
  the server keeps an inspect-only link to the debuggable SDK apps on that device: Inspect gets the SDK tree
  (layout sources, owners, padding and margins) without pressing Start. On that link the SDK only reports the top
  screen and answers Inspect; frames, the watchdog, StrictMode and layout reports start with a session as before.
  Starting a session moves its app over to the session (it reconnects in about a second) and stopping one moves it
  back while you still inspect. New fallback reasons, shown under the badge: `sdk_linking` (the first Inspect
  waited up to 6 s for the app to connect), `sdk_needs_session` (an app with SDK 0.5.0 or 0.5.1, which still links
  only during a session) and `sdk_link_busy` (another running Lionscope server holds the device's link).
- Device protocol v5: `welcome.mode` (`session` or `inspect`; servers and SDKs before v5 behave as before), and
  the dashboard's `inspectorFocus` message (dashboard protocol 5).
- Jetpack Compose in the Layout Inspector. On a Compose screen the SDK now sends the composables themselves instead
  of one opaque `AndroidComposeView`: the composables called from your code (`ProductCard`, `Button`, `Text`; the
  androidx Compose, Material and Navigation internals they call are folded in), each with the **Kotlin file and
  line it is called from** (`CartScreen.kt:87`), its `testTag` as id, text, content description and flags from its
  semantics, and bounds. Lazy list items hang under their list, an `AndroidView`'s View under its composable, and a
  `ComposeView` inside an XML layout under its views; Compose dialogs and popups are their own windows. The SDK
  turns Compose's tooling data on when it starts (before anything is composed), as Android Studio's Layout
  Inspector does; an app can opt out with the `io.github.risyadul.lionscope.composeInspection` meta-data. Password
  fields (password semantics or a password content type) never send their text. Compose UI stays a compile-only
  dependency: apps without Compose are untouched. Works with Jetpack Compose 1.6+ and Compose Multiplatform 1.8+ on
  Android.
- Picking on the Inspector's screen looks through composables that draw nothing and have no text, content
  description, test tag or click (an idle toast or snackbar host over the whole screen); they stay in the tree, and
  clicking again on the same spot steps to the view below. The SDK says whether a composable's own layout nodes
  paint anything (`composable.draws`: a background, border, image, text or draw modifier; omitted when it cannot
  tell); without it the dashboard looks through such composables only when they have no children.
- `Lionscope.trackNavigation(navController)` (also in `lionscope-noop`): navigation-compose destinations become
  screens, named by their route pattern (`product/{id}`, never argument values; a type-safe route by its class),
  with `dialog()` destinations as dialogs. The Screens lane, per-screen jank, stalls and the Inspector's screen
  follow them, and a composable's owner shows the destination it is drawn for. The README shows how to call it
  from a Kotlin Multiplatform `androidMain`.
- Dashboard: composables are tinted in the Inspector tree; their attributes show the call site ("call site"
  instead of the XML "end of start tag" note), the testTag, the destination as owner, and leave out alpha, layout
  params and the box model. Search also matches source files and destinations. Destination is a screen kind in
  the Screens lane.
- Agent tools: `inspect_screen` and `get_inspector_selection` label composables by name and testTag, give their
  Kotlin call site (`kind: compose`) instead of an XML layout, their destination, and `query` matches source files
  and destinations.
- Sample app: a Compose card inside the XML More screen, and a navigation-compose shop (lazy catalog under an idle
  full-size toast host, a product with an `AndroidView`, a sign-in form with password fields, a dialog
  destination).
- Live view editing in the Layout Inspector (SDK 0.8.0). The attributes pane of a selected View edits it on the
  running app: visibility (segmented control), alpha (slider and number), enabled, padding and margins (the
  box-model figure takes a number per side), layout width and height (`match_parent` / `wrap_content` / px),
  translation, elevation, background color, and on TextViews text, text size (sp) and text color (hex input with a
  swatch). Enter commits, Esc cancels; the field shows that the edit is applying and why one failed. The server
  applies it through the SDK link that captured the snapshot, then takes a new snapshot that keeps the view
  selected. Edits are temporary: they last until reverted, until the app sets the property itself (a rebound
  RecyclerView row) or until the view is recreated. Each edited field has a Revert button, and the tab's header shows
  "N live edits (temporary)" with Revert all. Needs a profiling session (the app takes edits only from a link with
  the link proof); without one the values show read-only with a hint to press Start. Composables, uiautomator
  snapshots and older SDKs are read-only (the pane says why; a composable points at its call site), and the text
  of password fields is never read, shown or set. A background color replaces the view's background (and turns
  its tint off) until reverted; the revert restores the drawable and its tint, keeping the view's padding.
- A color picker on the background and text color fields: the swatch opens a saturation/brightness square with hue
  and alpha sliders, the colors the screen's views already use, the recent ones, and an eyedropper that takes a pixel
  of the frozen screen (in every browser: it reads the snapshot's screenshot). Like the alpha slider it sends the color
  it rests on (on release, or 250 ms after the last key), never every step.
- Agent tools (device control): `set_view_property` (one property, or `padding` / `margin` as one number or four;
  answers with the element as the next snapshot shows it) and `revert_view_properties` (a property, a node, or every
  live edit). `get_inspector_selection` lists a node's `editable` properties, the state they need and its live
  edits; `inspect_screen` marks editable nodes; snapshots report `liveEdits`.
- Sample app: the Detail screen has a solid-color price tag, a PIN field and a Pay button to try live edits on.
- Stall origins (SDK 0.9.0): every main-thread stall says where its work came from: an RxJava task (the operator,
  the chain's consumer and **the line that subscribed the chain**), a coroutine (dispatcher, resumed continuation
  and, in kotlinx.coroutines debug mode, its name), a posted Runnable or Handler message (`LiveData.postValue`,
  `lambda in HomeFragment`), an input event or click, a Choreographer frame (layout and draw, animators, Compose),
  an ActivityThread callback or an idle handler. The Stalls tab has a **By line / By origin** switch over its
  ranking (a row filters the events), the stall detail an Origin section (with the subscribe stack and, for a cut
  stack, the outermost frames), and the Main thread lane's tooltip the origin. Stalls from older SDKs get an origin
  from their stack when it reaches the Looper.
- RxJava tracking (on by default; a switch in the Stalls tab, `set_sdk_options { rxTracking }`): during a session
  the SDK chains an `RxJavaPlugins` schedule handler and subscribe hooks after the app's own, keeps the stack of
  each `observeOn` subscription unmaterialised (at most 100 per second) and reads the chain only for a stall.
  About 1-3 µs per `observeOn` subscription, nothing measurable per scheduled task. RxJava 2 stays compile-only;
  apps without it, inspect-only links and processes without a session are untouched.
- Agent tools: `get_stalls` adds `origins` (stalls grouped by origin, the subscribe stack with `includeStacks`) and
  each recent stall's `origin`.
- Sample app: Home has an RxJava chain and a coroutine (`refresh-cart`) that block the main thread for 300 ms; the
  sample turns kotlinx.coroutines debug mode on.

### Security

- Network capture and mocks need a link proof: the server hands the app a per-process key through the SDK's
  `LinkKeyReceiver` (guarded by `android.permission.DUMP`, with `adb shell am broadcast`), and the SDK records
  requests and accepts mock rules only after the welcome's HMAC over its hello nonce checks out (`hello.nonce`,
  `welcome.proof`, `SdkStatus.network`). An app listening on `127.0.0.1:8700` in the server's place gets no network
  data and can't inject mocks.
- Redaction covers JSON keys at any depth, XML elements and attributes, fragment parameters, URL userinfo, URLs in
  `Location` / `Content-Location` / `Referer` / `Link`, error messages, and more names (`key`, `code`, `sig`,
  `signature`, `credential`, `jwt`, `pwd`, `*_key`, `X-Amz-*`, `X-Firebase-AppCheck`, …).

### Changed

- Each device with an inspect-only link gets its own SDK gateway listener, so every link is tied to the device it
  came from; the `adb reverse tcp:8700` mapping for it is made only while someone inspects that device and is
  never taken from, or removed for, another running Lionscope server.
- Device protocol v6 (v5 plus Compose): Inspector nodes may carry `composable`, `composition` and `destination`,
  and `screen.kind` may be `destination`, on session and inspect-only links alike. An SDK sends none of it to an
  older server (a destination is then a `fragment`), and an older SDK keeps working. The dashboard protocol stays 5.
- Device protocol v8 (v7 plus live view edits): SDK View nodes carry `view` (a key that names the View object for as
  long as it lives, and its editable state) and `inspectBegin` carries `liveEdits`; the server sends
  `setViewProperty` / `revertViewProperties`, answered by `viewPropertyResult`. The SDK applies edits only on a link
  with the v7 link proof (a profiling session) and answers anything else `unauthenticated`; snapshots say why their
  views can't be edited (`editBlocked`). Server → SDK lines stay flat JSON with `type` first; their golden lines are
  in `protocol/fixtures/gateway-messages.ndjson`. Dashboard protocol 7: `setViewProperty`, `revertViewProperties`
  and their `viewEdit` answer. Nothing changes on a link below v8, byte for byte.
- Device protocol v9 (v8 plus stall origins): `stall` may carry `outerFrames` (the outermost 16 frames of a stack
  cut at 64), `rx` (`task`, `consumer`, `subscribedAt`) and `coroutine`; `config` carries `rxTracking`, appended
  last, on v9 links only. Nothing changes on a link below v9, byte for byte. Dashboard protocol 8:
  `SdkOptions.rxTracking`, `setSdkOptions.rxTracking` and the new optional `StallSample` fields.
- The Inspector keeps a selection on the same view by its key when the SDK sends one, so it survives an edit of its
  text, size or position.
- A Compose top window now falls back to uiautomator only when the SDK could not read its composition, and says
  why: `compose_disabled` (composed before the SDK started, or opted out: restart the app), `compose_no_source`
  (built without Compose source information), `compose_failed`; `compose` remains for SDKs before 0.6.0.

### Fixed

- The SDK gateway sent `welcome` before checking the app's PID, so a local probe claiming a package could tell
  whether that package was being profiled. It now answers nothing until the PID is verified on the device the
  connection came from, and every refusal looks the same.

## [0.5.1] - 2026-10-24

### Added

- Dashboard views: a **Profiler · Inspector · Device** switch at the right of the top bar. **Inspector** shows
  only the device and the Layout Inspector, with the tree and the attributes side by side; **Device** shows only
  the device screen, larger, beside how to let an AI agent operate it (the `--allow-device-control` command to
  copy). Neither renders the charts or logcat, so nothing hidden keeps redrawing; a running session keeps
  recording. The view is in the address (`?view=inspect`, `?view=device`) and remembered per browser, the
  device column stays open in both, and pressing Inspect in the Device view switches to the Inspector view.

### Changed

- The README, the npm description and keywords, and the SDK's POM description now present Lionscope as a
  lightweight Android profiler and Layout Inspector in your browser that AI agents can use (MCP and CLI).
- Between 1280 and 1599 px the one-row top bar sits a little tighter and the server link shows only its status
  dot (the state stays in its tooltip and to screen readers), so Start / Stop keeps its label beside the new
  view switch.

### Fixed

- The Inspector tree now opens the path to a selection that was already there when it appeared (after reloading
  the page, or when a new snapshot keeps the selected view), instead of leaving it inside a closed branch.

## [0.5.0] - 2026-10-23

### Added

- Layout Inspector in the dashboard. An **Inspect** toggle in the device toolbar freezes the screen to a snapshot
  with an overlay: hover highlights the view under the pointer with its `Class#id` label, click selects it (the
  top-most window first, so a dialog is inspectable together with the screen behind it), `Esc` or the toggle
  returns to the live screen. The snapshot refreshes on its own about 0.7 s after the top screen changes, and on
  demand, with capturing and error states. Works for emulators and physical devices.
- **Inspector** side tab: a collapsible, searchable hierarchy with arrow-key navigation that follows the selection
  and syncs hover with the overlay, and an attributes panel (class, id, text, bounds, visibility, alpha, layout
  width and height, padding and margin with a box-model figure, flags, the owning Fragment and Activity, and the
  layout source as `layout.xml:line` with an "end of start tag" note). Badges show whether the tree came from the
  `SDK` or from `uiautomator` (with the reason), the capture time and the node count. A selection made by an AI
  agent shows up in the tab and on the screen.
- Agent tools for the Inspector: `get_inspector_selection` (always on, read-only) returns the element the user
  selected in the dashboard with all its attributes, its XML layout and line (noted as the end of the start tag),
  owner, ancestor path, children, the snapshot's device, screen, age and source, and a crop of the screenshot
  around the element (at most 512 px; none for window roots or elements over half the screen);
  `select_inspector_node` (always on) highlights a node in the dashboard as the AI's pick, and for such a node
  `get_inspector_selection` returns its structure only (no text, content description or image);
  `inspect_screen` (device control) takes a snapshot and lists its visible nodes. The MCP instructions tell agents
  to call `get_inspector_selection` when the user means "this element". On-screen text, content descriptions,
  resource ids and crops are marked as app data.
- Server: Inspector snapshots come from the SDK (device protocol 4) when the session's app on that device is
  linked and on top, else from `uiautomator dump` (also for Compose screens), with a `screencap` taken at the same
  moment. The last 5 snapshots (64 MB at most) stay in memory and their screenshots are served at
  `/inspector/<id>.png` (loopback Host, same origin only, never cached). When the SDK can't answer, the
  uiautomator dump gets a screenshot of its own. Snapshots over 8 MB fall back to uiautomator (`sdk_too_large`).
  New dashboard protocol 4 messages `inspect`, `selectInspectorNode`, `inspection` and `inspectorSelection` (with
  who selected: `user` or `agent`); the selection follows the element into a refreshed snapshot (same class, id
  and text, or the same class within 24 px) and is cleared otherwise.
- Device protocol 4: the server sends `inspect` and the SDK answers with `inspectBegin` and `inspectNodes` chunks
  (at most 32 KB each) or `inspectError`. The server reassembles and checks the chunks (in any order), gives up
  5 s after the request or its last line (15 s in all), and lets a pending request's own lines past the per-link
  line budget, up to the announced node count and 8 MB per answer. A malformed or too large answer fails that
  request only; the link stays up and the snapshot falls back to uiautomator. A line whose type changes between
  the first key and the parsed message closes the link.

### Changed

- UI trees for the agent tools and the Inspector's fallback are read by a small helper
  (`lionscope-ui-helper-v1.jar`, built from `android-sdk/ui-helper`, checksum-verified) that Lionscope pushes to
  `/data/local/tmp` and runs with `app_process` while it is in use, instead of a new `uiautomator dump` each time. It
  waits at most 500 ms for the screen to settle, so screens that keep animating (carousels, shimmer) no longer time
  out, and a read takes a few hundred milliseconds instead of seconds. It stops 20 s after the last read and removes
  itself; while it is connected, apps see accessibility as enabled and other automation (Appium, UiAutomator tests)
  can't connect. Not used below Android 7, where `uiautomator dump` stays the only path; it is also the fallback.

### Fixed

- The device toolbar no longer overflows its column (which made the FPS readout overlap the controls): the FPS
  readout moved to the navigation row under the screen.

- README: the device-control tools launch apps with `am start -W`, not `monkey`.

## [0.4.1] - 2026-10-23

### Added

- AI agents can use Lionscope (README: "Use with AI agents"): one tool layer in the server, served three ways.
  - **MCP over stdio**: `lionscope mcp` attaches to the Lionscope server running on `--port` or, when none
    answers, starts one in its own process (dashboard still at http://localhost:8701) that stops when the MCP
    client disconnects; if the server it uses stops, the next call starts one. Works with Claude Code, Cursor, VS Code, Codex, Gemini CLI, Devin Desktop (Windsurf) and Claude
    Desktop.
  - **Streamable HTTP MCP** at `http://localhost:8701/mcp` on the running server.
  - **`lionscope query <tool>`** for agents with only a shell: prints the tool's JSON result
    (`lionscope query stalls`, `lionscope query logcat --level E --limit 50`); `--list` prints every tool and
    its input schema.
- Read tools: `status`, `list_apps`, `get_summary`, `get_screens`, `get_stalls`, `get_strictmode`, `get_layouts`,
  `get_view_tree`, `search_logcat`. Session tools: `start_session`, `stop_session`, `set_sdk_options`. They
  compute the same numbers as the dashboard: the Screens, Stalls, Layouts and Logcat figures and the stat strip
  now come from one shared, dependency-free module (`@lionscope/protocol/insights`). Results that carry
  strings from the app (log lines, screen, layout and class names, stacks) are marked as untrusted data.
- Device-control tools, off unless Lionscope (or `lionscope mcp`) runs with `--allow-device-control`:
  `screenshot` (scaled to 720 px on the short edge), `tap`, `swipe`, `type_text`, `press_key` (navigation and
  editing keys only; no power, sleep or lock), `launch_app`, `boot_emulator`, `shutdown_emulator`. They use adb
  (`screencap`, `input`, `am start`) and the dashboard's emulator manager; at most two run at once per device.
- Element-based device control (same opt-in): `get_ui_tree` lists the screen's elements from `uiautomator dump`
  (text, content description, resource id, hint, bounds in device and screenshot pixels, flags; password text is
  never returned), `tap_element` taps the exact center of an element found by text, id or description (an
  ambiguous selector returns the candidates instead of tapping), `wait_for` waits for an element to appear or
  go away, `scroll_to` scrolls until an element is visible, and `type_text` can tap a field before typing. The
  dump is parsed by a strict, size-capped parser that never resolves entities.

### Security

- `/mcp` and `/api/agent/*` answer only a Host naming the server on loopback at its own port. `/mcp` refuses any
  `Origin` other than the dashboard's and the JSON tool API any `Origin` at all; the JSON tool API also requires
  `Content-Type: application/json` and an `X-Lionscope-Agent: 1` header, so a web page cannot call it without a
  CORS preflight, which is never approved. Text typed with `type_text` never reaches an error or a log line
  (adb errors no longer repeat the command line).
  Device control over HTTP MCP follows the server's flag only; the opt-in of `lionscope mcp` applies to its own
  client. It is an autonomy guard for AI agents, not a security boundary: local processes are trusted (as with
  adb), browsers are not.

### Changed

- The Android SDK is unchanged from 0.4.0 (only its version); 0.4.x SDKs and servers work together.

## [0.4.0] - 2026-10-22

### Added

- Layout inflation timing (SDK, Android 10+, `AppCompatActivity` screens only; plain `Activity` and
  `ComponentActivity` screens are not timed). The SDK installs a `LayoutInflater.Factory2` on each Activity
  before it is created (only when the Activity has none) and times view creation per XML layout, handing views
  on to AppCompat, so `MaterialButton` and the other substitutions are unchanged. Layouts inflated inside another
  one (`nested`) are also reported on their own, but per-screen totals count each inflation once; layouts are attributed to the Activity, Fragment or dialog whose
  view was being built. No Gradle plugin and no app changes. On by default; turn it off from the dashboard, or
  for the whole app with the `io.github.risyadul.lionscope.inflateTracking` meta-data set to `false` in the
  debug manifest (for apps that set their own `LayoutInflater` factory; see the README).
- View trees (SDK, all Android versions): once per screen visit, after its first frame and on main-thread idle,
  the SDK counts the window's views and finds its depth, the deepest path and the most common view classes.
- **Layouts** tab: the XML layouts the app inflates on the main thread, with count, total, mean and slowest
  time, views of the slowest inflation and the screens it ran on. Nested layouts (`<include>`s) get their own
  row, marked "nested": their time is already part of the layout around them. Sortable; library and framework layouts are hidden until
  "Show library layouts" is on. The tab explains when the device is older than Android 10, the SDK or server
  is too old, or tracking is off.
- Screens tab: **Inflate** (inflation time per screen, slowest layout in the tooltip) and **Views** (view count
  and depth from the latest view tree, deepest path in the tooltip) columns; in a narrow panel Views folds into
  the line under the screen name. Inflate counts each inflation once (nested ones are left out).
- Main thread lane: gold bars on the rail under the baseline for layout inflations of 16 ms or more, with a
  tooltip (layout, time, views, screen); a click opens the Layouts tab.
- "Inflation tracking" switch next to StrictMode in the Stalls tab.
- Sample app: a heavier Home screen (nested cards with includes and a `<merge>`) and an off-main-thread inflate
  button.

- Logcat: copy lines. Click a line to select it (shift-click for a range, Cmd/Ctrl-click to add or remove,
  Cmd/Ctrl+A for all) and press Cmd/Ctrl+C, or use the copy button on a line; lines are copied as
  `HH:MM:SS.mmm L Tag: message`.

### Changed

- Logcat drawer: one toolbar row instead of three (grip, pid, "matched of buffered" line count, level chips,
  search, Clear, collapse), so many more lines fit. The whole bar is the resize handle: drag anywhere but its
  controls, double-click it to toggle the maximum height; the grip keeps the keyboard splitter. Warning and
  error lines get a left rule and a light wash instead of a full tint.
- Device protocol 3 (`inflate`, `viewtree`, `config.inflateTracking`) and dashboard protocol 3. 0.2.x and 0.3.x
  SDKs keep working with this server (they negotiate 2 and send nothing new), and a 0.4.0 SDK works with older
  servers.

### Fixed

- The logcat drawer's size limits: the column was never measured, so the default and maximum heights were
  fixed numbers, and a maximised drawer could slide under the timeline toolbar.

## [0.3.1] - 2026-10-22

### Added

- Physical devices in the Device column: pick a phone connected over USB and see and operate its screen like
  an emulator's (touch, multi-touch, wheel, keys, Share clipboard, navigation, rotation, screenshot, frame size).
  Lionscope pushes the bundled scrcpy-server v5.0.1 (Apache-2.0, SHA-256 checked) over adb while the column is
  open; the phone's hardware encoder streams H.264 that the browser decodes with WebCodecs. Nothing is installed.
- **Shut down emulator** in the Device column and next to the picker, for any running emulator: one Lionscope
  didn't boot (e.g. from Android Studio), or one with a profiling session on it, is shut down after a
  confirmation; a running session is stopped first. The Android power key's tooltip now says it only turns the
  screen on/off.
- Clear messages when a phone refuses injected input (Xiaomi / HyperOS: "USB debugging (Security settings)"),
  when the mirroring server can't start, and when the browser can't decode H.264.

### Fixed

- The top bar no longer switches between one and two rows as the session status changes (PID, elapsed time,
  frames from SDK), which made the device screen shrink and grow. From 1280 px up it is one fixed-height row;
  when space is short, secondary status details collapse and stay available in the tooltips.

## [0.3.0] - 2026-10-22

### Added

- Emulators in the dashboard. The device picker lists every AVD, also the ones that are off, and boots them
  headless on the host GPU (`-no-window -gpu host`) as a Quick boot (snapshot) or a Cold boot
  (`-no-snapshot-load`). Emulators Lionscope booted can be shut down from the dashboard and are shut down when
  the server stops; emulators you started yourself are never shut down.
- Device column: the emulator's screen, live, operated from the browser: touch and drag, multi-touch (Alt+drag
  pinch), wheel scrolling, keyboard and pasted text, Back / Home / Recents / Power, rotation, a full-resolution
  screenshot, and a frame size of 360, 540 or 720 px. It uses the emulator's own gRPC endpoint, so nothing runs
  inside Android and the app's measurements are unaffected; it works with or without a profiling session.
- Share clipboard (on by default, can be turned off): desktop text goes onto Android's clipboard when you click
  or focus the emulator's screen (so Android's own Paste has it), text copied in Android lands on the desktop
  clipboard, and Cmd/Ctrl+V on the screen pastes into the focused field; any Unicode text up to 32 KB.
- A warning when the selected emulator renders in software (SwiftShader): frame times are then not
  representative.

### Changed

- Layout: Device column on the left, logcat in a resizable, collapsible drawer below the timeline, Screens and
  Stalls tabs on the right; below 1280 px the device screen opens as a drawer. The Screens table folds the dominant
  stage under the screen name in a narrow panel, so names stay readable.
- Dashboard protocol version 2 (the dashboard and the server ship together).
- The CLI bundle includes a gRPC client (`@grpc/grpc-js`, `@grpc/proto-loader`); the npm package still has no
  runtime dependencies.

### Fixed

- Starting a second Lionscope server on the same machine no longer removes the first one's `adb reverse` mapping
  (which cut its SDK link mid-session).

## [0.2.0] - 2026-10-21

### Added

- Main-thread stall detection: a watchdog posts a tick to the main thread every 50 ms and, when one is late by
  more than the threshold (100, 150, 250, 500 or 1000 ms; default 150 ms), samples the main thread's stack until
  it is free. Each stall reports its start, duration, screen, whether a debugger was attached and the most
  frequent sampled stack; a block is cut at 30 s. It runs only while a dashboard is connected at protocol v2 and
  an activity is started.
- Opt-in StrictMode reporting (API 28+, off by default): disk, network, slow-call and leaked-closable violations
  with their stacks. It extends and never replaces the app's policies, refuses policies with death, dialog,
  flash or dropbox penalties or an app listener, never re-arms death-on-network, coalesces to 1 per second per
  stack and 10 per second overall, and restores the app's policies when disabled or when the link closes.
- Dashboard: a Main thread lane under Frame time, a Stalls tab (offenders by culprit line, event list, stack
  detail with framework frames collapsed, copy), a Stalls column in the Screens table, and controls for the
  threshold and StrictMode. The culprit is the first app frame, past generated ViewBinding/DataBinding classes;
  without one, the first third-party library frame, so an SDK waiting on its own lock is named instead of
  `Unsafe.park`.
- Device protocol v2: `stall` and `strictmode` messages from the SDK and a `config` message from the server. It
  is negotiated, so a 0.1.1 server or SDK keeps working with a 0.2.0 one at protocol v1.

### Changed

- The server sanitizes or drops invalid stall and StrictMode messages instead of closing the link.
- The SDK removes control and format characters from every text field it sends.
- Generic package roots (`io.github`, `com.google`, ...) use three segments when deciding which frames and
  screens belong to the app.

## [0.1.1] - 2026-10-21

### Added

- `npx lionscope`: the new [`lionscope`](https://www.npmjs.com/package/lionscope) npm package runs the server and
  dashboard without cloning the repository. It is a single esbuild bundle (server, protocol, `ws`, `zod`) plus
  the built dashboard, with no runtime dependencies. `--port`, `--device-port` and `--adb` override the existing
  `LIONSCOPE_PORT`, `LIONSCOPE_DEVICE_PORT` and `LIONSCOPE_ADB` environment variables; `--help` and `--version`
  print the usage and the version. There is no option to listen on anything but `127.0.0.1`.
- Device protocol negotiation: the server accepts a `hello.protocolVersion` from `MIN_DEVICE_PROTOCOL_VERSION`
  (1) to `MAX_DEVICE_PROTOCOL_VERSION` (1000, a sanity cap) and answers `welcome` with the lower of the SDK's and
  its own version; out-of-range versions are logged as unsupported. The SDK stores the negotiated version.

### Changed

- The server skips and counts (with a throttled log line) SDK messages of a type it does not know instead of
  closing the connection. Known message types are still validated strictly. Together with negotiation, this
  lets an SDK and a server from different releases work together from 0.1.1 on; a 0.1.0 server still rejects
  any protocol version other than 1 and closes the connection on unknown types.
- Port values (flags and `LIONSCOPE_PORT` / `LIONSCOPE_DEVICE_PORT`) must be plain decimal numbers from 0 to
  65535; hex, exponents and padded values are rejected.
- `Lionscope.VERSION` in both SDK artifacts comes from the Gradle build version (the git tag on JitPack) instead
  of a hard-coded string.
- The server finds the dashboard in `LIONSCOPE_DASHBOARD_DIR`, then next to the running bundle (npm package,
  which never falls back to other directories), then in the repository's `dashboard/dist`.

### Fixed

- SDK: library fragments are no longer reported as the top screen. A map or other library child fragment (e.g.
  `SupportMapFragment`) inside an app fragment used to replace it in the screens lane; the SDK now reports the
  deepest app-owned fragment of the shown chain (same first two package segments as the top Activity), still
  descends through library containers such as `NavHostFragment`, and a library dialog falls back to the screen
  beneath.

## [0.1.0] - 2026-10-21

Initial open-source release.

### Added

- Server (Node.js, `127.0.0.1` only): ADB-only collectors for CPU and threads (`/proc/<pid>/stat`), memory
  (`dumpsys meminfo --local`), frames (`dumpsys gfxinfo framestats`), logcat for the app's PID and process
  start / restart / death markers, kept in 10-minute ring buffers and streamed over a WebSocket.
- Dashboard (React + uPlot): device and app picker, stacked charts on one shared time axis (1, 5 or 10 minutes,
  pausable), logcat side panel, SDK connection status with install instructions.
- Optional Android SDK on JitPack (`com.github.risyadul.Lionscope:lionscope`, debug builds only) and a no-op
  artifact for release builds: top-screen tracking (Activity, Fragment, DialogFragment, with optional screen
  aliases), per-frame `FrameMetrics` with a stage breakdown, a per-screen table, and a sample app.
- SDK gateway over `adb reverse` (NDJSON over TCP): hello timeout, rate limits, line and connection caps, and
  PID verification against the session's device before any data is accepted.

[Unreleased]: https://github.com/risyadul/Lionscope/compare/0.14.0...HEAD
[0.14.0]: https://github.com/risyadul/Lionscope/compare/0.13.0...0.14.0
[0.13.0]: https://github.com/risyadul/Lionscope/compare/0.12.0...0.13.0
[0.12.0]: https://github.com/risyadul/Lionscope/compare/0.11.0...0.12.0
[0.11.0]: https://github.com/risyadul/Lionscope/compare/0.10.0...0.11.0
[0.10.0]: https://github.com/risyadul/Lionscope/compare/0.9.0...0.10.0
[0.9.0]: https://github.com/risyadul/Lionscope/compare/0.5.1...0.9.0
[0.5.1]: https://github.com/risyadul/Lionscope/compare/0.5.0...0.5.1
[0.5.0]: https://github.com/risyadul/Lionscope/compare/0.4.1...0.5.0
[0.4.1]: https://github.com/risyadul/Lionscope/compare/0.4.0...0.4.1
[0.4.0]: https://github.com/risyadul/Lionscope/compare/0.3.1...0.4.0
[0.3.1]: https://github.com/risyadul/Lionscope/compare/0.3.0...0.3.1
[0.3.0]: https://github.com/risyadul/Lionscope/compare/0.2.0...0.3.0
[0.2.0]: https://github.com/risyadul/Lionscope/compare/0.1.1...0.2.0
[0.1.1]: https://github.com/risyadul/Lionscope/compare/0.1.0...0.1.1
[0.1.0]: https://github.com/risyadul/Lionscope/releases/tag/0.1.0
