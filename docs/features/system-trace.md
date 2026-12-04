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

## How capture works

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
   it into a private temporary directory (mode `0700`, up to 3 captures / 256 MB on disk), and cleans up the
   on-device file.
4. **One capture per device.** Starting a second capture on the same device (including while a previous cleanup is
   still finishing) returns `capture_in_progress`. Active captures on the session's device are stopped and cleaned
   up automatically on session start/stop, emulator shutdown, and server close; captures on other devices and
   already-stored traces stay available (up to 3 captures / 256 MB on disk) until evicted or server close.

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

## HTTP API and agent tools

- HTTP (loopback Host and allowed Origin checks):
  - `GET /api/system-trace` — active captures, stored captures, and `trace_processor` status.
  - `POST /api/system-trace/start` — start a capture window (`{ serial?, packageName?, durationMs? }`).
  - `POST /api/system-trace/stop` — stop, pull, clean up, and parse (`{ serial? }`).
  - `POST /api/system-trace/trace-processor/download` — one-time confirmed download (`X-Lionscope-Settings: 1`,
    `{ "confirm": true }`).
- MCP / `lionscope query`:
  - `capture_system_trace` (requires **Agent device control**): `action: "start" | "stop" | "capture"` with
    optional `durationMs` (`5000–120000`), `serial`, and `packageName`.
  - `get_system_trace` (read-only): lists active and stored captures or returns one capture by `id`.

See [Security model](../security.md) for the download and config trust boundaries, and
[Known limitations](../limitations.md) for API 29–30 jank attribution caveats.
