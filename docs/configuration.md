# Configuration

| Flag                          | Env var                       | Default        | Purpose                                                                    |
| ----------------------------- | ----------------------------- | -------------- | -------------------------------------------------------------------------- |
| `--foreground`                |                               | off            | Run the server in this terminal rather than starting a background instance |
| `--port <port>`               | `LIONSCOPE_PORT`              | `8701`         | Dashboard HTTP + WebSocket port                                            |
| `--device-port <port>`        | `LIONSCOPE_DEVICE_PORT`       | `8700`         | SDK gateway (TCP, NDJSON); reached via `adb reverse`                       |
| `--adb <path>`                | `LIONSCOPE_ADB`               | auto           | Path to the `adb` binary                                                   |
| `--android-cli <path>`        | `LIONSCOPE_ANDROID_CLI`       | auto           | Path to the optional Android CLI executable                                |
|                               | `LIONSCOPE_FFMPEG`            | auto           | Path to `ffmpeg` for host-side emulator H.264 encoding                     |
|                               | `LIONSCOPE_TRACE_PROCESSOR`   | auto           | Path to `trace_processor_shell` (skips cache and confirmed download)       |
| `--disable-device-control`    |                               | enabled        | Disable agent device control; dashboard device controls are independent    |
| `--disable-network-bodies`    |                               | enabled        | Hide captured body text from agents; dashboard capture is independent      |
| `--disable-storage-read`      |                               | enabled        | Disable Storage reads and writes in dashboard and tools                    |
| `--disable-storage-write`     |                               | enabled        | Keep Storage read-only, including SQL tools                                |
| `--disable-session-recording` | `LIONSCOPE_RECORD_SESSIONS=0` | enabled        | Disable automatic JSONL session recording (`reports/sessions/`)            |
| `--allow-session-recording`   | `LIONSCOPE_RECORD_SESSIONS=1` | enabled        | Re-enable automatic JSONL session recording                                |
|                               | `LIONSCOPE_DASHBOARD_DIR`     | auto           | Built dashboard to serve                                                   |
|                               | `LIONSCOPE_STATE_DIR`         | `~/.lionscope` | Private background state and operational log directory                     |

Flags win over environment variables. Without `LIONSCOPE_DASHBOARD_DIR`, the server serves the dashboard that
ships next to it in the npm package, or `dashboard/dist` in a clone. Without `LIONSCOPE_FFMPEG`, the server
probes `ffmpeg` on `PATH` for a working H.264 encoder, in this order: `h264_nvenc`, `libx264`, `h264_qsv`,
`h264_vaapi`, then `h264_videotoolbox` on macOS. It automatically falls back to gRPC `PNG` if none works. Without
`LIONSCOPE_TRACE_PROCESSOR`, Lionscope looks for the SHA-256-verified Perfetto v59.1 `trace_processor_shell` cached
under `~/.cache/lionscope/trace_processor/<sha256>/`, and downloads it only after one-time user confirmation via
`lionscope trace-processor install` (or `POST /api/system-trace/trace-processor/download`). The built-in download
ignores `HTTP_PROXY` / `HTTPS_PROXY`; on proxied or offline hosts, download the binary separately and set
`LIONSCOPE_TRACE_PROCESSOR` to its path. There is no option to
listen on anything but `127.0.0.1`.

## Optional Android CLI

Lionscope checks `--android-cli`, `LIONSCOPE_ANDROID_CLI`, `PATH`, then `~/.local/bin/android` (on Windows,
`android.exe`). A missing or non-executable override stops discovery. Fix the path or remove the override
and restart the server. Lionscope never installs the [Android CLI](https://developer.android.com/tools/agents/android-cli)
and starts without waiting for it.

Use `lionscope status` for availability or `lionscope query status` for the full `androidCli` result.
Capabilities come from command help. The version is for display. Status reads return the latest snapshot
while Lionscope checks for a changed executable in the background. Missing installations are rechecked
at most once every ten seconds unless you explicitly refresh.

In the Obsidian Signal command bar, open the CLI badge and choose **Re-check** after installation.
Check each capability separately. Automatic APK installs can fall back to adb, and basic Perfetto capture
works with adb from API 29. Screenshot annotation and label resolution have separate checks.
Heap dumps require compatible CLI support. The dashboard can import analysis JSON even when the
analyzer command is missing.

### Artifact analysis

Open **Artifacts → APK Analyzer** at `/artifacts/analyze` without a device or profiling session.
Choose **Full (D8/R8)** or **Basic (offline)** before dropping a file, browsing for one or entering
an absolute path on the server host. Full analysis can download the R8 pack on first use and falls back
to Basic if the pack is unavailable offline. Use **Recent** to switch builds and **Baseline** to
compare measurements and reported permissions. The solid Measured badge identifies a rule the CLI
reported directly. The dashed Suspected badge flags a potential issue whose impact needs verification.

Without Android CLI, use **Import analysis JSON** with a single-result `android analyze --format=json`
report or a Lionscope analysis summary (up to 32 MiB). Imports stay in the browser until you leave
the analyzer. Missing measurements appear as **Not available yet**.

`GET /api/analyze` returns `androidCli.capabilities.analyze` and up to ten recent `analyses`. Both POST
routes require `X-Lionscope-Analyze: 1` and return the summary directly. Send JSON such as
`{"artifactPath":"/build/app.apk","analysis":"basic"}` to `POST /api/analyze` (4 KiB maximum), or stream
`application/octet-stream` to `POST /api/analyze/upload?filename=app.apk&analysis=all`.
APK, AAB, JAR and AAR files are limited to 512 MiB. A missing analyze capability returns HTTP 503 with
`android_cli_unavailable` and an installation hint.

Use `basic` to avoid fetching the R8 optimization pack. The default `all` retries in basic mode if the
download fails offline. Explicit `optimization` reports failure directly. Each CLI invocation allows
120 seconds and 32 MiB of output. Lionscope caches summaries by content SHA-256, mode and CLI version
in memory and under `LIONSCOPE_STATE_DIR/artifacts/analyses/` (default `~/.lionscope/artifacts/analyses/`).
A read-only or unsafe cache directory leaves the in-memory cache available.

## Background lifecycle

After global installation (`npm install -g lionscope@latest`), run `lionscope` from any directory. It starts in
the background and prints the dashboard URL, PID and log path only after the server is ready. It stays alive
when the launching terminal closes. This is an on-demand process, not a login/reboot service.

```bash
lionscope                         # same as lionscope start
lionscope status
lionscope logs                    # last 100 lines, reading at most 256 KiB
lionscope logs --follow            # Ctrl+C stops following, not the server
lionscope stop                    # graceful session/device cleanup
lionscope --foreground            # foreground server, Ctrl+C stops it
```

Use `--port <port>` consistently for an alternate instance. Background commands require a fixed dashboard
port; `--port 0` is supported with `--foreground` only.

## Persistent system traces

Both capture engines store traces in `${LIONSCOPE_STATE_DIR:-~/.lionscope}/artifacts/traces/`.
The server keeps up to 10 traces and 512 MiB total, with a 128 MiB limit per trace. It evicts the oldest
unpinned traces first. To pin or unpin a trace, send `PATCH /api/system-trace` with `X-Lionscope-Settings: 1`
and a JSON body such as `{"id":"trace-1-123","kept":true}`. If pinned captures leave too little space,
unpin one before capturing again. A kept trace survives session cleanup independently of `keepSession`,
which keeps an Android CLI profiler session ready for another recording.

See [System traces](features/system-trace.md) for Android CLI capabilities, Compose and adb fallback.

## Permissions

Agent device control, Network bodies for agents, Storage read and Storage write are enabled on a fresh
installation. Open **Permissions** in the dashboard or use the CLI to change them without restarting:

```sh
lionscope permissions                         # current permissions as JSON
lionscope permissions --disable-storage-write # keep Storage read-only
lionscope permissions --disable-storage-read  # disable both Storage reads and writes
lionscope permissions --allow-storage-write   # re-enable both Storage reads and writes
lionscope --disable-device-control            # start or update the running instance
```

Use `--disable-network-bodies` to hide body text from agents. This does not stop Network capture or hide it
from the dashboard. Device control governs agent tools, not dashboard emulator controls. Permissions do not
remove SDK proof, active-session, registered-Room, SQL validation, bounds or conditional-edit checks.

Changes apply to new operations immediately after being saved. Already running operations may finish;
revocation does not roll back a committed edit. The SDK receives Storage consent through the existing v11+
config message without changing the link. Preferences live in `<port>.permissions.json` under
`LIONSCOPE_STATE_DIR` (default `~/.lionscope`), with mode 0600 on POSIX. They survive server restarts and are
independent by server port. A corrupt file refuses startup with its path, rather than silently re-enabling
permissions. Explicit startup flags override saved choices and save the result; absent flags preserve them.
The `--allow-*` flags remain supported for re-enabling permissions.

MCP stdio starts with all four client permissions enabled. Its `--disable-*` flags restrict that client;
an attached server's disabled permissions always take precedence. Legacy allow headers cannot override server
settings. MCP HTTP discovers the current enabled tool set on each request. A stdio client may still cache tool
names; execution checks current server permissions on every call. Reconnect when a harness needs discovery
refreshed. Permissions are not themselves exposed as an agent tool.

`lionscope stop` stops profiling and performs the usual cleanup, including shutting down emulators booted by
that instance. It does not kill a PID from a state file. Instances started in a foreground terminal, by MCP or
by an older CLI are reported as started elsewhere; manage them through their original owner. Startup errors
and occupied ports return an error and point to logs where available.

Each port has a private `<port>.json` ownership record and `<port>.log` under `LIONSCOPE_STATE_DIR`. The record
contains the local control key; keep it private. State/log files are created with mode 0600 and a new directory
with mode 0700 on POSIX. Logs append across restarts; a log at least 5 MiB is moved to `<port>.log.1` at the next
start, replacing the previous archive. A continuously running process does not rotate its log automatically.
Logs remain after stop and are not recordings of app storage or HTTP bodies. Stale state after an unclean
exit is checked against the live server and recovered on the next start. Deleting live ownership state loses
CLI lifecycle control of that instance.

Development scripts (`npm run dev`, `npm run lionscope`) retain foreground behavior. `lionscope mcp` continues
using stdio, and a server it creates in-process still stops when that MCP client disconnects.

## Session recording

Automatic session recording is enabled by default for every profiling session. Recordings are written as
append-only JSONL with a sidecar metadata file under `${LIONSCOPE_STATE_DIR:-~/.lionscope}/reports/sessions/`
(`<sessionId>.jsonl` and `<sessionId>.meta.json`), using private permissions (`0700` directory, `0600` files).

- **Persistent port setting**: `--disable-session-recording` and `--allow-session-recording` persist `{ "enabled": <boolean> }` in `${LIONSCOPE_STATE_DIR:-~/.lionscope}/<port>.recorder.json` (`0600`). Passing either flag when a server is already running on `--port` with a different effective setting exits with an error; stop the running server before changing session recording.
- **Single-run override**: `LIONSCOPE_RECORD_SESSIONS=0` or `LIONSCOPE_RECORD_SESSIONS=1` overrides recording for that server launch only without updating `<port>.recorder.json`. Explicit CLI flags override the environment variable.
- **Per-session bounds**: Each recorded session is capped at `10,000` visits, `720` ten-second buckets, `100` distinct screens, `8 MiB` total file size, and a `4 MiB` sub-budget for per-screen `detail` records so detail updates cannot starve `visit` or `bucket` records. Async queues are capped at `4,096` entries, `8 MiB` serialized writer bytes (equal to one session file budget), and `200,000` deferred span references so realistic paced sessions drop zero records while burst memory remains bounded. Oversized lines, full queues, and reached limits emit explicit R1 truncation markers (such as `max_detail_bytes`, `max_line_bytes`, `write_queue_overflow`, and `late_spans_dropped`).
- **Late-span handling**: Visit record construction waits until the `2 s` late-span grace window passes (or releases earlier at the `32`-bucket open-bucket cap, explicit flush, or session stop) so causal spans and method stats from the SDK's next ~300 ms flush attach without emitting a truncation marker. Spans lost after the visit record has been written, after grace expiry, or after open-bucket eviction still emit an aggregated `late_spans_dropped` marker and flag session comparisons with `data_truncated`.
- **Store retention and notices**: The session directory is bounded to `30` sessions and `256 MiB`, evicting the oldest unkept sessions first and never deleting sessions marked kept. When kept-only sessions fill the store, Lionscope stops recording new sessions and surfaces a visible `reports_store_full` notice on dashboard clients and `status` output. Write failures emit a rate-limited `reports_write_error` notice and never block or abort profiling sessions. On startup, unfinished sessions are marked `interrupted` and trailing partial JSONL lines are tolerated during reads.
- **Recorded vs omitted data**: Recordings include app metadata (`versionName`, `versionCode`, debuggable flag from `dumpsys package`, network type from `dumpsys connectivity`), visit timing/breakdown metrics, 10 s resource/frame/stall buckets, startup metrics, and top slowest/near-median per-screen detail references. HTTP bodies and headers are never written (even when network bodies are enabled); URLs in span, visit, screen, library and method labels are redacted to sanitized `host/path/{id}` templates without query strings, fragments or credentials, and each URL in a `db` span label is replaced with `{url}` from its scheme up to the next ASCII whitespace or line break (a raw ASCII space inside a URL ends the replacement, so the text after it is kept) (header free text such as the title only has credential-like values masked, and a renamed title is stored without credential filtering). `db` and SQL-shaped span labels are masked (`[hidden: storage read disabled]`) whenever Storage read permission is disabled, and Storage values, Logcat text, and raw stack traces are never written.

## JVM heap capture

Install or upgrade the optional Android CLI for heap capture. Use `GET /api/heap-dumps` to check support,
active captures and disk usage. Send JSON to `POST /api/heap-dumps/capture` with `X-Lionscope-Heap: 1`.
The optional `serial` and `packageName` default to the active session. An explicit positive `pid` skips
the process lookup. Set `timeoutSeconds` from 10 to 180 (default 60). The default `type` is `hprof`
(API 29+, `gc` defaults to true). On API 31+, `perfetto` skips GC and reports shallow sizes when a
verified trace processor is available. Capture never downloads the processor. One capture can run per device.

Under `${LIONSCOPE_STATE_DIR:-~/.lionscope}/artifacts/heapdumps/`, private directories (0700) hold raw files
and metadata (0600). The store retains up to five dumps of at most 512 MiB each and 1 GiB combined across
restarts, evicting the oldest unkept dump first. Allow additional space for staging. Inspect metadata with
`GET /api/heap-dumps/:id`, download sensitive raw data with `GET /api/heap-dumps/:id/download` (also HEAD),
or remove it with `DELETE /api/heap-dumps/:id` and `X-Lionscope-Heap: 1`. Review files before sharing.
