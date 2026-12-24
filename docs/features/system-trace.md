# System traces (Perfetto)

Lionscope can record bounded [Perfetto](https://perfetto.dev/) system traces over `adb` on Android 10 (API 29) and
newer, alongside a profiling session. System traces are optional: per-screen summaries and SDK timelines work on
API 23+ without Perfetto.

## Supported Android versions

| Android API           | Capture                                                  | Jank source                                                                                    | On-device trace cleanup                                                |
| --------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| API 31+ (Android 12+) | Supported                                                | Perfetto FrameTimeline (app-against-system attribution)                                        | Deleted after pull (`rm -f`)                                           |
| API 30 (Android 11)   | Supported                                                | SDK FrameMetrics (no app-against-system attribution); Perfetto gives CPU-side frame breakdowns | Deleted after pull (`rm -f`)                                           |
| API 29 (Android 10)   | Supported (emulators verified; real phone check pending) | SDK FrameMetrics (no app-against-system attribution); Perfetto gives CPU-side frame breakdowns | Fixed file overwritten with a ~0.1 s minimal trace when `rm` is denied |
| API 28 and below      | Unsupported                                              | SDK / `gfxinfo` only                                                                           | –                                                                      |

## Choosing a capture engine

`engine: "auto"` uses Android CLI systemtrace on API 31+ when available for a debuggable or
shell-profileable app. Basic requests fall back to adb, including on API 29–30. Set `engine: "adb"`
to force adb. Explicit `engine: "android-cli"`, preparation, graphics, launch and custom tracing options
require Android 12 or later. Check `capabilities` and `preparedSessions` in `GET /api/system-trace`.

Use `POST /api/system-trace/prepare` or the agent's `prepare` action to configure a session before launch.
Supply `serial` and `packageName` when there is no active profiling session. Set `compose: true` to enable
`compose.composition` and `compose.recomposition`. The CLI also accepts `preset` (`default` or `graphics`),
`enable` and `disable` arrays of supported CPU, GPU, Vulkan or Compose options, and an optional `activity`.
Start on the same target with `launch: true` to launch during recording. A prepared session keeps its original
configuration. CLI durations are rounded to whole seconds. Stop with `keepSession: true` to record another
segment with that configuration.

When available, Compose metrics include slice count, recomposition and skip evidence and summed slice
duration (nested slices may overlap). Timelines show up to 200 matching slices per visit from at most 2,000
per trace. Labels are untrusted app data. Local Reports metadata can contain `linkedTraceIds` for completed
captures on the same device and package. The recording remains usable after eviction.

## How adb capture works

1. **Binary TraceConfig.** Lionscope encodes a single server-owned binary protobuf `TraceConfig` using `protobufjs`
   and a vendored subset of Perfetto v59.1 config protos (`server/src/perfetto/protos/`), and pipes it to
   `perfetto -c - --background -o /data/misc/perfetto-traces/lionscope.pftrace` over `adb shell -T -e none`.
   Only the target package (`atrace_apps`) and duration cap (`5 000–120 000` ms, default `60 000` ms) vary.
   Unknown fields (`compact_sched`) and data sources (`android.surfaceflinger.frametimeline`) are ignored by
   Android 10–11's binary parser, so one config serves API 29–36.
2. **Checking `traced`.** Before starting, the server reads `getprop init.svc.traced`. If `traced` is not
   `running`, capture fails immediately with a typed `traced_disabled` error telling you how to enable it:

   ```sh
   adb shell setprop persist.traced.enable 1
   ```

   Lionscope never sets `persist.traced.enable` itself.

3. **Stopping and pulling.** Stopping sends `kill -TERM <pid>`, polls `/proc/<pid>` until the `perfetto` process
   exits, checks that `/data/misc/perfetto-traces/lionscope.pftrace` is non-empty and within the 128 MB cap, pulls
   it into a private directory (mode `0700`, up to 10 captures / 512 MiB on disk), and cleans up the
   on-device file.
4. **One capture per device.** Starting a second capture on the same device (including while a previous cleanup is
   still finishing) returns `capture_in_progress`. Active captures on the session's device are stopped and cleaned
   up automatically on session start/stop, emulator shutdown, and server close; captures on other devices and
   stored traces [survive restarts](../configuration.md#persistent-system-traces) until evicted.

## Parsing with `trace_processor_shell`

Lionscope parses pulled traces one-shot using Perfetto's native `trace_processor_shell` (v59.1, Apache-2.0, ~15 MB,
pinned by SHA-256).

- Lionscope **never** downloads `trace_processor_shell` silently or on an agent's request.
- To install it once after reviewing the version, URL, size, and SHA-256 checksum:

  ```sh
  lionscope trace-processor status
  lionscope trace-processor install
  ```

  The binary is verified against its pinned SHA-256 and cached under
  `~/.cache/lionscope/trace_processor/<sha256>/`.

- To use a local binary instead (required on proxied or offline hosts, since the built-in download ignores
  `HTTP_PROXY` / `HTTPS_PROXY`, and on unsupported host architectures), set
  `LIONSCOPE_TRACE_PROCESSOR=/path/to/trace_processor_shell`.
- Captures taken before `trace_processor_shell` is installed are kept on disk with `parseStatus:
trace_processor_unconfirmed` and are parsed lazily on the next `get_system_trace` or `GET /api/system-trace` read
  once `trace_processor_shell` becomes available.

Queries resolve the app process by the session's PID first (falling back to package name only if no PID was
recorded), skip `actual_frame_timeline_slice` on API 29–30, match SurfaceFlinger counters with GLOB patterns
(`HW_VSYNC*`, `*FrameMissed*`), run with `--no-agent --format csv` in a clean environment with a 10 s timeout, and
cap extracted in-memory rows at 8 MB per capture.

## Merging into summaries and timelines

When a parsed system trace overlaps a screen visit, Lionscope merges its rows into the per-screen summary
(`GET /api/screens/visits/:id/summary`, `get_screen_summary`) and visit timeline
(`GET /api/screens/visits/:id/timeline`, `get_screen_timeline`) using `CLOCK_MONOTONIC` timestamps and
Protocol 16 `{monoNs, wallMs}` clock anchors (falling back to wall-clock alignment flagged `approximate` when a
visit lacks `monoNs`):

- **API 31+ (Android 12+):** adds FrameTimeline app-against-SurfaceFlinger jank attribution and jank frame markers
  to the summary and timeline, alongside CPU frame phase breakdowns when present.
- **API 29–30 (Android 10–11):** jank counts remain on SDK FrameMetrics (no app-against-system attribution), while
  Perfetto `android_frames` and UI/RenderThread slices provide slow-frame CPU phase breakdowns
  (`Choreographer#doFrame` children such as `measure`, `layout`, `draw`, `inflate`, `RV OnBindView`, and
  RenderThread `DrawFrame` / `dequeueBuffer`).
- **Thread states and GC:** clips main-thread scheduler states (`Running`, `Runnable`, `Sleeping`, `IO wait`) to
  the visit bounds and maps ART GC events (`android_garbage_collection_events`) and main-thread GC/suspend waits.
- **Confidence, truncation, and defaults:** wall-clock fallback alignments set `perfetto.approximate: true` and
  label Perfetto-derived findings `approximate` (while SDK FrameMetrics jank counts stay `measured`). When a
  capture hits the 8 MB memory cap or an `ORDER BY ts LIMIT` cutoff falls before a visit ends,
  `perfetto.truncated` / `perfetto.truncatedSections` report the affected sections, a `perfetto_trace_truncated`
  summary note is emitted, and only the affected Perfetto-derived findings are downgraded to `approximate`. When
  `HW_VSYNC` counters were not captured, `cpuFrames.vsyncPeriodEstimated` is `true` and slow CPU frames default to
  a `16.67 ms` threshold with an explanatory note.
- **SDK-only independence:** summaries and timelines never require Perfetto; when no parsed trace overlaps a visit,
  the output is identical to the SDK-only result.

## Exporting `.pftrace`

`GET /api/system-trace/:id/export.pftrace` downloads the stored device trace with Lionscope `TrackEvent` packets
appended directly onto the `.pftrace` bytes (encoded with `protobufjs` from the vendored Perfetto v59.1 trace
protos):

- Uses `BUILTIN_CLOCK_MONOTONIC` (`3`) and Lionscope's own `trusted_packet_sequence_id` so appended slices align to
  the exact nanosecond with the device trace's `ClockSnapshot`.
- Attaches a process-level **Lionscope Screens** track (`upid` matched by the app's PID) and a **Lionscope** child
  track under each thread so SDK spans stay on the app's threads without interleaving with atrace slices.
- Skips SDK spans marked `sectioned: true` (already emitted via `android.os.Trace` into the device trace) so nothing
  is drawn twice. Database span labels follow the **Storage read** permission.
- **Unfiltered other-process data:** the exported `.pftrace` retains the device capture's unfiltered `sched`,
  `binder`, and `system_server` data from other processes in v1. The response includes an
  `X-Lionscope-Export-Notice` header (and capture views include `exportNotice`) reminding you before sharing.

## Dashboard overlays and export UI

Inside Profiler's **Screens** tab (Visit Summary and visit waterfall):

- **Timeline strips:** when a parsed trace overlaps a visit, compact strips render above the waterfall
  on the same time ruler — **FrameTimeline** app vs SurfaceFlinger jank on API 31+ (or segmented **CPU frames**
  UI / inflate / RenderThread phases plus an API 29–30 banner on Android 10–11), **ART GC** pills with pause
  ticks, **Compose recomposition** on API 31+ when present, and a **Main thread state** ribbon (`Running`, `Runnable`, non-red teal hatched `IO wait`, `Sleeping`). Strips
  follow step zoom. Compose names are untrusted app data. Markers support roving-tabindex keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`), show per-section `partial`
  badges when a query hits its limit before visit end, and update an inline live detail bar when selected.
- **Visit Summary & empty states:** adds a Perfetto trace card, Main thread state bar and table (with top IO wait
  kernel function when available), Garbage collection metrics, and API 29–30 slow CPU frame phases. Approximate
  and truncated findings use dashed card borders, `~`-prefixed italic values, and explicit badges. Without a
  trace, strips stay hidden and Visit Summary shows one quiet **System trace · Optional** card on API 29+ (with
  **Capture trace** / **Stop trace** and one-time `trace_processor_shell` download confirmation) or **System
  trace · Unavailable** (`SDK-only`) on API 28 and below with capture and export hidden.
- **Export `.pftrace` button:** available in both the Visit Summary Perfetto card and the visit waterfall
  header. A confirmation dialog explains that the trace contains unfiltered system-wide process data.
  Cancel is focused by default. Confirming runs a
  stat-only `HEAD` availability check (showing `Exporting…` with `aria-busy="true"` while pending and an inline
  `role="alert"` error if the capture was evicted or unreachable) before triggering the native browser download.

On first use Android CLI may need to download its profiler pack. Prepare and start allow 90 seconds.
If setup fails, check connectivity and retry after the download finishes. Heap capture allows 120 seconds
for the process by default, including setup. An explicit heap timeout still overrides this deadline.

## HTTP API and agent tools

- HTTP (loopback Host, cross-site refusal, and allowed Origin checks):
  - `GET /api/system-trace` — active captures, stored captures (with `exportUrl` and `exportNotice`), and
    `trace_processor` status.
  - `PATCH /api/system-trace` — pin or unpin with `{ id, kept }` and `X-Lionscope-Settings: 1`.
  - `POST /api/system-trace/prepare` — prepare or replace an Android CLI session with the trace options above.
  - `POST /api/system-trace/start` — start with optional serial, packageName, durationMs, keepSession and trace options.
  - `POST /api/system-trace/stop` — stop and parse, or cancel a prepared session (`{ serial?, keepSession? }`).
    Request `keepSession` separately for each segment.
  - `GET /api/system-trace/:id/export.pftrace` — download merged `.pftrace` with Lionscope `TrackEvent` tracks
    appended.
  - `POST /api/system-trace/trace-processor/download` — one-time confirmed download (`X-Lionscope-Settings: 1`,
    `{ "confirm": true }`).
- MCP / `lionscope query`:
  - `capture_system_trace` (requires **Agent device control**): `action: "prepare" | "start" | "stop" | "capture"` with
    optional `durationMs` (`5000–120000`), `serial`, and `packageName`.
  - `get_system_trace` (read-only): lists active and stored captures (including `exportUrl` and `exportNotice`) or
    returns one capture by `id`.

See [Security model](../security.md) for the download, export contents, and config trust boundaries, and
[Known limitations](../limitations.md) for API 29–30 jank attribution caveats.
