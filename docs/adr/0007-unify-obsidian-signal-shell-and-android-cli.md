---
status: accepted
---

# Unify Live, Reports and Artifacts in Obsidian Signal and add optional Android CLI support

Accepted 2026-12-23. Epic #196 tracks implementation in #197–#209. The owner chose **Direction B — Obsidian
Signal** for the dashboard and progressive Android CLI support for the server. These decisions describe the
target architecture. They make no change to the Android SDK or the negotiated device protocol.

## Problem

At `141298c`, following the Reports link leaves the Live document. The browser closes its WebSocket and loses
the paused chart window, Logcat position, visit selection and in-memory SQL work. The server can keep
recording, but the developer loses the context needed to compare that recording with a previous one. The two
pages also choose themes independently and explain the same screen visit with different timelines.

A developer with only `adb` should still be able to profile an app. The Android CLI adds incremental APK
installs, Compose tracing and heap dumps on supported devices. Static build analysis needs no device at all. A
single "CLI installed" flag cannot tell the dashboard or an agent which actions will work.

## Amendments and preserved contracts

This decision supersedes the 2026-12-11 amendment to
[ADR 0002](0002-organize-navigation-by-debugging-workflow.md) that isolated `/reports` on a separate page. It
supersedes [ADR 0006](0006-reports-performance-dashboard.md)'s dual-entry build, Reports-only UI kit,
standalone navigation and Neutral Slate/Blue palette, including the entry isolation retained by visual Reports
v2. Reports keeps its address and its own recorded data source. ADR 0005 gains a second trace engine alongside
adb. Persistent retention replaces its temporary three-trace store. Its instrumentation and evidence rules
stay in force.

### Storage and permissions

- **[ADR 0001](0001-edit-storage-values-for-debugging.md)** keeps the three-pane Storage workbench with
  sources on the left, a paged grid in the centre and the row editor on the right. Use an editor sheet below
  1200 px and stack sources below 640 px. On protocol 12+ the dashboard and agents receive original Storage
  values, including credentials, and can edit primary keys. Older links keep their restrictions. Preserve
  exact types, numeric bits, row digests, constraints and technical read-only cases, including views,
  virtual/internal and library tables, truncation and deferred foreign keys. Keep explicit Apply and Discard.
  Apply uses compare-and-set on all edited fields in one Room transaction. A conflict preserves the draft
  beside current values. A confirmed key change moves selection to the new identity. A confirmed missing row
  clears its draft. Preference edits target one existing key and cannot be atomic against app writes. Offer
  conditional **Revert row edit** only for a confirmed final eligible edit on the same link. Preserve
  provisional, late and uncertain outcomes. Never automatically retry a write after timeout or disconnect.
- **[ADR 0003](0003-add-a-database-query-workbench.md)** keeps Tables and Query on the same sources. On
  protocol 13+, Run or Ctrl/Cmd+Enter executes one `SELECT`, `WITH`, `INSERT`, `UPDATE` or `DELETE` on the
  registered app-owned Room connection and its transaction. Never open a second SQLite connection. Server and
  SDK independently enforce consent, grammar, target restrictions and bounds (16,384 characters, 200 rows, 256
  columns, 240 KiB reply and a cooperative 250 ms transaction budget). Keep projections read-only. Reject
  transaction control, schema changes, attached writes, placeholders, `RETURNING` and `ROLLBACK` conflicts.
  SQL mutation attempts clear table drafts and undo offers. Refresh Tables on return. SQL mutations have no
  compare-and-set or undo. Keep SQL drafts, results and up to 20 history entries in memory only until the
  session or link ends. Never audit SQL text or literals.
- **[ADR 0004](0004-enable-permissions-by-default-with-live-settings.md)** keeps one top-bar **Permissions**
  modal with four switches. Agent device control, Network bodies for agents, Storage read and Storage write
  start enabled. Turning read off disables write. Turning write on enables read. Reject conflicting patches.
  The server validates and saves choices privately per port before applying and broadcasting them. Show
  pending, offline and failed changes without letting late HTTP replies override confirmed state. The local
  CLI and dashboard administer permissions. Check each agent invocation against current settings and client
  restrictions. The device control and Network bodies switches limit what agents can do and read. Neither
  changes dashboard access. Storage reads require read consent and writes also require write consent, a
  running session and its authenticated link. SDK consent starts off, resets on disconnect and is rechecked
  before queued work runs. Revocation cannot undo an action already in progress.

### Navigation and performance evidence

- **[ADR 0002](0002-organize-navigation-by-debugging-workflow.md)** keeps five debugging workflows under Live.
  Selecting a timeline request opens contextual details with **Open in Network** for that request. Switching
  workspaces or modes keeps the target, session, recording, `/ws` and any active `/ws/screen` connection
  alive. Preserve table, row and draft on the same app and SDK link. Clear stale work on app or link
  replacement, even while Storage is hidden. Navigation must never retarget an edit.
- **[ADR 0005](0005-record-per-screen-timelines-with-build-time-instrumentation.md)** keeps debug-only
  build-time hooks and probes, manual SDK APIs, release no-op parity and bounded, failure-contained recording.
  SDK-only summaries and timelines work on API 23+ without Perfetto or the Android CLI. Keep protocol 16
  negotiation, link proof, older-link fallbacks, bounded span and method stores, visit and library
  attribution, monotonic clock mapping and explicit approximate, truncated and lower-bound indicators. Show
  the summary first and the timeline on demand. Overlap alone cannot establish causation. Network bodies and
  database labels still follow the respective permissions.
- **[ADR 0006](0006-reports-performance-dashboard.md)** keeps the server's default-on, opt-out incremental
  `RecordedSessionV1` JSONL recorder, atomic sidecars, interruption recovery, bounded detail slots and
  backward-compatible import/export. Keep the 10,000-visit, 720-bucket, 100-screen and 8 MiB session limits.
  Resolve typical and slowest details at read time and preserve merged late-frame counts. Preserve import
  provenance and exclude imported copies from automatic baseline selection. The pure
  `@lionscope/protocol/reports` analysis layer owns thresholds, comparisons, findings, wording and time
  formatting. The UI renders its output. Keep visual-first, low-text presentation, the evidence rules below
  and the strict production CSP across all modes.

## Decision 1 — One Vite SPA and the Obsidian Signal design system

Serve `index.html` for `/` and the `/reports*` dashboard routes, including `/reports` and `/reports/`. Retire
`reports.html`, its second bootstrap, the two build passes and `profilerBundleGuard.mjs`. Load workspaces and
heavy charts in lazy route chunks. Keep API and asset handling separate so missing files and rejected paths
cannot resolve to the app shell.

Keep real links and use browser history for in-app transitions. Preserve all existing query parameters,
including unrelated keys, and support direct entry, reload, Back and Forward. The Live `view` values remain
`profile`, `inspect`, `network`, `storage` and `device`. Reports retains
`menu=overview|screens|sessions|compare`, `session`, `screen`, `details=1` on Screens, `before` and `after`.
Recover visibly from missing sessions. Selecting a historical session must never change the live target.

The shell owns connections, session state and the active mirror above the route boundary. Keep paused charts,
Logcat position and visit selection in memory while navigating. Cancel obsolete page reads and ignore late
results. Reports continues to read recorded sessions through `/api/reports/*`, independently of the live
ten-minute window.

### Navigation and controls

Use the approved B00–B10 designs. A 56 px left icon rail with accessible names selects **Live**, **Reports**
or **Artifacts**. Group commands in pills across the header. Keep the device, app, recording state and
Start/Stop controls visible across modes. The header also holds Android CLI status and setup, a quick
**Install APK** delta popover, Permissions and the theme control. Group related charts and actions in bento
cards with a 12 px radius.

- **Live > Performance** brings Record trace and Dump heap alongside synchronized uPlot lanes and Logcat. Heap
  and Crashes join Visits, Stalls, Layouts, Startup and Saved State as tabs. Crashes reads the existing
  `crashLog`. The collapsible right-hand phone mirror is available here and in **Layout Inspector**.
- **Live > Network** starts with the mirror docked on desktop. **Live > Storage** and Heap initially
  use the full width for analysis. Each remembers its own desktop visibility choice for the life of the page.
  This revises the initial Storage default in ADR 0002. Narrow drawers open only by explicit request. **Live > Device & E2E** makes the mirror primary, alongside Location,
  **App Setup** (install, deep links, runtime permissions and confirmed Clear App Data) and redacted **Active
  Notifications**. Android app permissions remain separate from Lionscope's Permissions modal.
- **Reports** keeps Overview, Screens, Sessions and Compare. **Artifacts > APK Analyzer** works without a
  connected device or profiling session. Hide the mirror in both modes without disturbing live state.
- At 390 px use a full-width navigation drawer and keep **■ Stop** visible while recording. The mirror becomes
  a closable overlay on narrow screens. Below 640 px or on coarse pointers give actions at least 44 px
  targets. Use 16 px inputs below 640 px. Scroll wide grids internally, restore focus on Escape, keep focus
  visible and respect reduced motion.

### Theme, tokens and CSP

Share the owned `shadcn/ui` primitives on `@base-ui/react` and Tailwind v4 across all routes. Compile CSS at
build time, wrap the root in `<CSPProvider disableStyleElements>` and supply static scrollbar styles. Keep
`style-src 'self'` and `font-src 'self'`, with zero runtime `<style>` elements and zero production CSP
violations. Use self-hosted Inter for UI, a monospace face for identifiers and exact values, and
`font-variant-numeric: tabular-nums` for aligned figures.

| B00 role      | Dark                   | Light                  |
| ------------- | ---------------------- | ---------------------- |
| Canvas        | `#0B0B0D` obsidian     | `#F8F7F4` alabaster    |
| Surface       | `#141417`              | `#FFFFFF`              |
| Elevated      | `#1C1C21`              | `#F0EEE9`              |
| Hairline      | `#27272E`              | `#E2DFD7`              |
| Primary ink   | `#F4F3F0`              | `#181715`              |
| Secondary ink | `#A1A09A`              | `#5E5B54`              |
| Action        | `#F59E0B` signal amber | `#B45309` burnt copper |
| Active text   | `#FBBF24`              | `#B45309`              |
| Healthy       | `#34D399`              | `#047857`              |
| Critical      | `#F87171`              | `#B91C1C`              |

Use one **System / Light / Dark** setting in `lionscope.theme`. Migrate `lionscope.reports.theme` only when
the new choice is absent. Follow OS changes in System and repaint canvases on theme and cross-tab changes.
Require WCAG AA contrast of at least 4.5:1 for text and 3.0:1 for meaningful graphics and control boundaries.
Reserve hairlines for decoration. Keep the [design contract](../../DESIGN.md)'s automated colour-vision
deficiency checks (OKLab distance at least 10 normally and 6 under simulation for tested pairs). Pair colour
with text, shape or pattern.

### Reading a visit or comparison

Live visits and **Reports > Screens > Show details** share one virtualized `VisitWaterfall` with
`PerfettoTimelineStrips` aligned above it. Retire `VisitTimelineCanvas` and `VisitSummaryView` once both paths
have parity. Keep keyboard tree navigation, filters, search, zoom, selected-step facts and collapsible **Time
per function** at 1,500 steps. Show self wait as thick bars, child wait as thin lines and parallel work with
hatching. Show frame, ART GC, main-thread and Compose recomposition strips only with matching evidence. Label
**IO wait** with a non-red cerulean diagonal hatch.

Keep Overview's aligned canvas plots usable at 10,000 visits with an accessible table alternative. Lead with
figures and charts. Keep methodology and confirmation steps in labelled disclosures. Default Reports views
stay at or below 40% of R19's word count on the same three-record fixture at 390 and 1440 px in both themes.

- Pair **Slow** with a solid square, **Sometimes slow** with a half-filled square, **A bit slow** with a
  diamond, **OK** with a ring and **Not available yet** with a dash. Missing time never reads `0 s`.
- Reserve solid **Measured** for measured causal spans on the waiting path. Use dashed **Suspected** for
  approximate, sampled, interval-based or correlated evidence and say how to confirm it. Prefix estimates with
  `~`. Keep unexplained time visible and rank findings by total extra wait.
- Preserve comparability checks, sample minimums and deadbands. Use one startup source per session (SDK when
  present, otherwise adb). Different sources preclude a startup verdict. Require three timed visits or
  launches per side, or 1,000 frames per side for late frames. **Not enough data** and **≠ Not comparable**
  explain why without timing claims, deltas or the words "slower" or "faster". For a supported timing change
  use red **▲ Slower** or strong neutral ink for **▼ Faster**, with "probably" for estimates. Keep
  same-direction causes and offsets apart.

## Decision 2 — Progressive, non-blocking Android CLI integration

Auto-detect the user-installed `android` binary. Never install it automatically or wait for it before serving
requests. All existing functionality remains available with `adb` and the optional debug SDK. Offer
enhancements individually. If a CLI-only operation is unavailable, name the missing capability and give a
setup hint (`503 android_cli_unavailable` for HTTP). Check the selected device's API level before starting a
profiler process and return `422 unsupported_api` for an unsupported request.

### Discovery and status

1. Resolve `--android-cli`, `LIONSCOPE_ANDROID_CLI`, `PATH`, then `~/.local/bin/android` in that order. Report
   a broken explicit override without silently choosing another executable. Resolve home paths inside runtime
   functions. Module-level absolute paths risk embedding the build host in the CLI bundle.
2. Use one argv-only `execFile`/`spawn` runner with `shell: false` and `windowsHide: true`. Inject
   `--no-metrics` at `argv[0]` on every call, including probes and cleanup. Validate arguments, reject NULs,
   use `--device <serial>` for device selection, bound output and runtime, propagate cancellation and scrub
   secrets from errors and logs.
3. Probe `--version` for display and each subcommand's `--help` for the required flags. Never gate on a
   hardcoded version. Probe install, capture, resolve, trace preparation, tracing options, session cleanup,
   heap dumps and analysis independently with bounded concurrency and timeouts. Cache by
   `(path, size, mtimeMs)` and refresh on binary change, removal or explicit re-check.
4. Extend MCP `status` with `androidCli` (installed, source, path, version, probedAt, capabilities and hints),
   keeping `server.version` intact. Add a browser-safe `GET /api/status` with the home prefix replaced by `~`.
   **Re-check** calls `POST /api/status/android-cli/refresh` with `X-Lionscope-Settings: 1`. Broadcast
   refreshed browser-safe `androidCli` state over `/ws`. Keep the agent and daemon endpoints private.
5. Emit one non-blocking startup info line, on stderr for MCP stdio, and add a line to `lionscope status`. The
   ready popover lists capabilities. The dismissible **CLI optional** popover offers copyable setup
   instructions and Re-check without blocking profiling.

### Existing tools and fallbacks

**Install.** Keep `install_apk` inputs and results compatible. Share `stageArtifactSnapshot` with the
analyzer. Accept only absolute host paths with allowed extensions (`.apk` only for install), reject symlinks
and special files, open once with `O_NOFOLLOW` where supported and verify the descriptor. Copy at most 512 MiB
to a clean server-generated `0600` file in a private `0700` directory. The dashboard's
`POST /api/app-setup/install-apk` supports both a host path and streamed upload. Pass only the staged path to
either engine and clean up in `finally`, including on abort.

Default `strategy` to `auto`. When supported, run
`android --no-metrics install --device <serial> --use-delta-install --apks <snapshotPath>`, adding
`--install-options=-g` only when requested. In automatic mode, if delta install is unavailable or fails, use
`adb install -r` on the same device and snapshot with the same grant choice. Never fall back after
cancellation or an explicit `delta` request. An explicit `adb` request skips delta install. Return the method,
duration and any sanitized fallback reason or hint.

**Screenshots.** Keep the UI tree as the first choice and plain adb screenshots as the default. For a sparse
or opaque tree offer `screenshot { annotate: true }` using `screen capture --annotate`. Keep the original
unscaled PNG privately before `scalePng()` changes coordinates and strips metadata. Resolve labels against
that original with `screen resolve`. Scale only the display copy. Skip `diffBaselines.setScreenshot()` for
annotation requests so `diff_screenshot` never compares drawn labels.

Bind the capture to the device, dimensions and current `BaselineToken`. For `tap { label: "#N" }` and the read
helper `resolve_screenshot_labels`, reject stale, unknown or out-of-bounds targets. Invalidate labels on input
or rotation. Keep at most one 64 MiB capture per device and delete it on replacement, device removal or
shutdown. If annotation fails, return an adb screenshot with `annotated: false` and a hint. Coordinate taps
still work.

### System traces and heap dumps

Keep manual 5–120 s capture windows and one trace per device. Extend `SystemTraceService` behind
`capture_system_trace`, `get_system_trace` and `/api/system-trace` with an `android-cli` engine. Both engines
feed the same bounded parser, clock merge and `.pftrace` exporter.

| Device    | System trace                                                    | JVM heap dump with Android CLI |
| --------- | --------------------------------------------------------------- | ------------------------------ |
| API 23–28 | SDK-only timeline, no trace capture or export                   | Unavailable                    |
| API 29–30 | adb Perfetto explains CPU frames. SDK FrameMetrics counts jank. | `hprof` only                   |
| API 31+   | FrameTimeline, adb fallback and optional CLI tracing            | `hprof` or `perfetto`          |

On API 31+ allow CLI system traces for debuggable apps and apps that permit shell profiling
(`profileable` with `PROFILEABLE_BY_SHELL`) without requiring an SDK link. This grants no SDK access.
Expose `profiler systemtrace`
`prepare`, `start` and `stop`, launch options (`--launch`, `--activity`) and allowlisted
`compose.composition`, `compose.recomposition`, `gpu.*` and `vulkan.*` options when supported. Pass package,
activity, preset and enable/disable flags only at session creation. Convert `durationMs` to CLI seconds. Route
basic automatic requests to adb when needed. Never silently discard an explicit CLI-only option or set
`persist.traced.enable`.

Extract `compose_slices` when present and merge them into visit summaries and timelines. Link Reports through
optional `linkedTraceIds`. Keep recordings readable when links are absent or traces have been evicted. Keep
the one-time user confirmation and pinned size and SHA-256 checks for `trace_processor_shell`. Agents cannot
authorize the download. Run the processor one-shot with `--no-agent` and bounded output.

`HeapDumpService` backs `capture_heap_dump`, `get_heap_dumps` and `/api/heap-dumps`. Serialize captures per
device. Check that the target is debuggable and use `pidof` to check liveness before capture. Always pass an
explicit `--type` to `profiler heapdump capture`. Allow `--gc` only for `hprof` and report it skipped for
`perfetto`. Suggest HPROF on API 29–30. Stream HPROF headers and record tags within three seconds without
buffering the file. For Perfetto, when the processor is ready, bound `heap_graph_class` and
`heap_graph_object` queries to ten seconds and report object counts and shallow sizes. The B05 retained sizes
and leak examples are synthetic. Shallow bytes alone establish neither retention nor a leak.

Track Lionscope-owned profiler sessions by device and ID (`lionscope-<port>-st-<seq>` for traces and
`lionscope-<port>-hd-<seq>` for heaps). On timeout, abort, session stop, emulator shutdown or server close,
run bounded best-effort `profiler session terminate` and clean staging files. Sweep verified orphans for this
server port in the background on startup. Leave other owners' sessions alone.

### Artifact analysis and fixture validation

`ArtifactAnalyzerService` backs the read-only `analyze_artifact` tool. List recent results with
`GET /api/analyze` and submit a local path with `POST /api/analyze`. Stream browser drops through
`POST /api/analyze/upload` into the same private staging area. Enforce the 512 MiB limit while streaming and
delete the file in `finally`. Hash bytes as they pass and memoize bounded summaries by SHA-256, analysis mode
and CLI version.

Run `android --no-metrics analyze --analysis=<mode> --format=json <stagedPath>`. Validate the JSON, coerce
proto3 decimal-string `int64` fields with range checks, cap permissions and keep-rule diagnostics and strip
host paths. Disclose that optimization can fetch an R8 pack on first use. If that pack is unavailable offline
during full analysis, retry once with `--analysis=basic` and return `partial: true`. Mark missing R8 fields
**Not available yet**. With no CLI, offer **Import analysis JSON** with the same validation.

**Verified in Stage 1.** The local CLI (`1.1.16919734`) accepted leading `--no-metrics`. Subcommand help
advertised the device, trace and heap options. A JAR analysis fetched the optimization pack and emitted
`results[0].optimization.libraryAnalysisResult` with string `dexSizeBytes` and numeric counts. The basic run
returned only the artifact path. These observations cover the audited binary and sample.

**To verify in U5 before finalizing the parser.** Capture sanitized golden JSON fixtures for a sample debug
`.apk`, release `.aab` and `.jar`. Check the actual proto `oneof` branches, manifest, DEX and resource fields,
keep-rule diagnostics and whether R8 exposes removed bytes per package. Show only supported breakdowns. Never
apportion aggregate savings to packages without evidence.

## Consequences and risks

**Persistent local data.** `SystemTraceStore` and `HeapDumpStore` retain captures across restarts. Under
`LIONSCOPE_STATE_DIR` (default `~/.lionscope`), enforce count and byte limits independently.

| Store                  | Count | Per item |   Total |
| ---------------------- | ----: | -------: | ------: |
| `reports/sessions/`    |    30 |    8 MiB | 256 MiB |
| `artifacts/traces/`    |    10 |  128 MiB | 512 MiB |
| `artifacts/heapdumps/` |     5 |  512 MiB |   1 GiB |

The combined retention budget is about **1.75 GiB**. Temporary uploads, staging files and tool caches can take
additional space. Show usage, limits, eviction order and cleanup controls. Evict the oldest eligible item
first, protect active and kept items and explain when no space can be reclaimed. Validate IDs and directory
containment, use private `0700` directories and `0600` files or account ACLs, refuse symlinks and write
metadata atomically.

**Trust and disclosure.** Preserve the [security model](../security.md). Bind to `127.0.0.1` and retain Host
and Origin checks for sockets. Guard dashboard APIs with exact loopback Host/port, allowed Origin, cross-site
refusal and bounded bodies. Require the applicable mutation headers, including `X-Lionscope-Report: 1`,
`X-Lionscope-Heap: 1` and `X-Lionscope-Analyze: 1`. Agent device actions and screen and notification reads
still require device control. Keep app setup and notification target checks. Redact notification credentials
and tag app, device and artifact strings as untrusted in agent responses. Keep raw heap strings, host artifact
paths and secrets out of summaries and logs.

Keep recording and import redaction, including URL and credential filtering and masking database labels when
Storage read is off. Never record HTTP headers or bodies, Storage values, Logcat text or raw stacks. Keep raw
artifacts local and separate from session exports. Stream downloads as same-origin, no-store attachments with
`X-Lionscope-Export-Notice` and a visible warning. Traces can contain other processes' data. Heap dumps can
contain credentials and personal data.

**Verification.** A shared shell increases the risk of eager loading and CSS regressions. Check lazy chunks
and run Playwright under production CSP at 320, 390, 430, 768, 1024 and 1440 px in both themes. Check keyboard
and touch interaction, contrast, zero horizontal page overflow, deep links and uninterrupted sockets,
recordings and drafts during mode changes. The 23 approved Stage 2B previews establish visual intent. Browser
behaviour and device integrations need separate evidence.

Use `FakeAdb` and `FakeAndroidCli` plus a cross-platform Node stand-in exercising the real process runner.
Fail the stand-in unless the first CLI argument is `--no-metrics`. Headless CI needs no real `android` binary,
device or network for these tests. Exercise missing, partial, full and hanging CLIs, stamp changes, API
28/29/30/31/36 gates, fallback, cancellation, orphan cleanup, permissions, redaction and quotas. Use synthetic
PNG, trace, heap and golden analysis fixtures. Test the HTTP and MCP contracts and check the bundled CLI for
build-machine paths. Stand-ins cannot establish device support.

## Rollout

Epic #196 groups the work into four waves. Each issue retains its own review and verification gates.

| Wave   | Issue    | Scope                                                                     | Depends on |
| ------ | -------- | ------------------------------------------------------------------------- | ---------- |
| Wave 1 | U1 #197  | Android CLI runner, capabilities and status alongside ADR 0007            | —          |
| Wave 2 | U2 #198  | Snapshot staging, delta install, annotated screenshots and App Setup APIs | U1         |
| Wave 2 | U3 #199  | Persistent system traces and Compose                                      | U1         |
| Wave 2 | U4 #200  | JVM heap capture, summaries and downloads                                 | U1         |
| Wave 2 | U5 #201  | Analyzer fixtures, service and streamed uploads                           | U1         |
| Wave 2 | U6 #202  | Shared tokens, primitives, SPA and header overlays (B00)                  | U1         |
| Wave 3 | U7 #203  | Live Performance, Heap and Crashes (B01, B05)                             | U3, U4, U6 |
| Wave 3 | U8 #204  | Shared visit waterfall and Perfetto strips (B02)                          | U3, U6     |
| Wave 3 | U9 #205  | APK Analyzer (B03)                                                        | U5, U6     |
| Wave 3 | U10 #206 | Layout Inspector and Network (B06, B07)                                   | U2, U6     |
| Wave 3 | U11 #207 | Storage and Device & E2E (B08, B09)                                       | U2, U6     |
| Wave 3 | U12 #208 | Reports Overview, Screens, Sessions and Compare (B04, B10)                | U6, U8     |
| Wave 4 | U13 #209 | Remove legacy CSS and build glue, verify all routes and update docs       | U7–U12     |

U2–U6 can proceed in parallel. Coordinate the shared staging helper between U2 and U5. U7–U11 can proceed in
parallel after their prerequisites. U12 follows U8. Keep the legacy views working during migration and remove
them only after parity checks. Update [DESIGN.md](../../DESIGN.md) and browser contracts with deliberate
changes and finish the documentation and changelog sweep in U13.
