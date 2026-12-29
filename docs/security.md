# Security model

- The Obsidian Signal shell serves Live, Reports and Artifacts from one loopback origin. Production uses
  `style-src 'self'` and `font-src 'self'`. Styles and fonts ship with the dashboard. Components must avoid
  runtime `<style>` injection. The Location map may request OpenStreetMap images when opened.
  Switching workspaces preserves the live connection and its permission checks.
- Background CLI instances additionally expose `/api/daemon/status` and `/api/daemon/stop`. They require an
  exact loopback Host/port, a POST with JSON content type, no Origin header and the instance's random control
  key from its private ownership record. The key is not returned by status or placed in process arguments.
  Foreground and MCP-owned servers do not expose these controls. The CLI verifies live ownership rather than
  signaling a stored PID, so stale metadata does not authorize stopping another process. State/log files are
  created with POSIX mode 0600 under a new mode-0700 directory; Windows uses the account's filesystem ACLs.
- The server listens on `127.0.0.1` only. WebSocket upgrades are accepted only from a loopback Host/Origin
  (blocks cross-site WebSocket hijacking and DNS rebinding). Every dashboard message is validated.
- The AI agent endpoints (`/mcp`, `/api/agent/<tool>`) refuse a Host other than `localhost` / `127.0.0.1` at
  the server's own port (DNS rebinding). `/mcp` refuses any `Origin` other than the dashboard's, and the JSON
  tool API refuses any `Origin` at all (CSRF); it also needs `Content-Type: application/json` and
  `X-Lionscope-Agent: 1`, which a web page can only send after a CORS preflight that the server never approves.
  Typed text never appears in errors or logs. Device-control tools follow the enabled-by-default device permission and client restrictions; disabled server
  permissions cannot be overridden by legacy allow headers. These settings are not a security boundary against
  local processes (which can already run adb). App data in tool results is marked as untrusted.
- Static analysis accepts an absolute regular APK, AAB, JAR or AAR path from a trusted local caller.
  The read-only tool needs no device permission. Only choose artifacts you trust the installed CLI to parse.
  Both `/api/analyze` and its upload route check the loopback Host and port, reject cross-site fetches and
  foreign origins, and require `X-Lionscope-Analyze: 1` for POST. Path inputs reject symlink files. The server
  streams up to 512 MiB into a private temporary snapshot (0700 directory, 0600 file) and removes it after
  analysis. The Android CLI can fetch its R8 pack on first use with `all` or `optimization`.
  The cache retains only ten validated summaries (up to 1 MiB each, 0600 files in a 0700 directory), including
  basenames and SHA-256 hashes. It excludes host paths and raw artifacts. Treat the returned metadata,
  permissions (up to 500) and keep-rule diagnostics (up to 100) as untrusted.
- `GET /api/status` and `POST /api/status/android-cli/refresh` require the exact loopback Host and port,
  reject cross-site fetches and foreign origins, and disable caching. Refresh also requires
  `X-Lionscope-Settings: 1`. HTTP dashboard and WebSocket views replace the Android CLI home prefix with
  `~`. The local agent status includes the full executable path. Choose a trusted executable and PATH.
  Discovery runs only version and help probes, using argument arrays with `--no-metrics` first, a restricted
  environment, time and output limits, and redacted diagnostics. It never invokes a host shell.
- `GET /api/crashes` serves bounded, redacted Java and native reports for the current or last session.
  The tab badge uses `?count` to omit report contents. The endpoint requires the server's loopback Host and
  port, checks supplied origins, rejects cross-site requests and disables caching. Treat stacks as private.
- The screen visit read endpoints (`GET /api/screens/visits`, `/api/screens/visits/:id/summary`, and
  `/api/screens/visits/:id/timeline`) require an exact loopback Host/port, refuse cross-site fetches
  (`Sec-Fetch-Site: cross-site`) and foreign `Origin` headers, and respond with `Cache-Control: no-store` and
  `Cross-Origin-Resource-Policy: same-origin`. Like `get_screen_summary` and `get_screen_timeline`, they need no
  new permission; optional HTTP request/response bodies inside them follow the Network bodies permission (and
  respect `X-Lionscope-Network-Bodies: 0`), and database query labels follow the Storage read permission (and
  respect `X-Lionscope-Storage-Read: 0`).
- Dashboard setup routes require the exact loopback Host and port, refuse cross-site fetches and foreign
  Origins, and send no-store, same-origin responses. All POSTs require `X-Lionscope-Settings: 1` and device
  control. Under `/api/app-setup/`, POST `install-apk`, `deep-link`, `permissions` or `clear-data` with the
  corresponding agent tool JSON (32 KiB maximum). GET `permissions` reads installed permissions.
  `GET /api/notifications` requires device control and retains session targeting and credential redaction.
  APK uploads use `application/octet-stream` with a `filename` ending in .apk and optional `serial`,
  `grantPermissions` and `strategy` query parameters. A generated filename in a private directory (0700)
  holds at most 512 MiB (0600). The upload name never selects a host path.
- `POST /api/screenshot/annotate` and `POST /api/screenshot/resolve-labels` share agent screenshot state.
  Treat the original PNG as sensitive. Lionscope retains one unscaled annotated capture per device (64 MiB
  maximum) in a private temporary directory. Replacement, device removal, agent input or shutdown removes
  it. Resolution checks session and connection generations and display dimensions. Annotation requests
  never replace screenshot diff baselines, even when capture falls back to adb.
- Device serials, package names, permission names, deep-link URIs, and host APK paths are checked against strict
  patterns and passed to `adb` as argument arrays, never through a host shell (with POSIX single-quoting for remote
  device shell metacharacters). Failed ADB calls sanitize `-d` intent URIs and redact credentials in stderr before
  logging or returning errors. `install_apk` accepts only an absolute path to an existing regular `.apk` file on the
  host (rejecting symlinks), opens the descriptor once, copies at most 512 MiB into a private snapshot, and deletes it after
  installation. Both Android CLI delta install and adb receive only the staged path. Automatic fallback
  reuses the same file and grant choice. Cancellation and explicit delta requests prevent retry. `clear_app_data`, `set_app_permissions`, and `get_notifications` are restricted to the
  profiling session's target device and package (`clear_app_data` also refuses all system packages;
  `set_app_permissions` validates every permission against declared permissions and Android's runtime/dangerous class
  before applying changes). `get_notifications` requests a package-filtered active dump, redacts credentials with the
  same rules as `search_logcat`, and marks all app-derived notification text as untrusted data. `set_orientation` and
  `set_display_options` record original device values before the first change and restore them automatically on
  `stop_session`, emulator shutdown, or server close (or explicitly via `restore_device_settings`). `pinch` runs
  through an exclusive multi-touch lease on the active mirror session (scrcpy or emulator gRPC) and lifts accepted
  down pointers in cleanup. All mutating E2E tools and screen/notification readers require enabled device-control
  permission and respect `--disable-device-control` (`wait_for_screen` without device control is restricted to the
  active session's device and package).
- Wireless ADB targets (`adb pair`, `adb connect`, `adb disconnect`) reject leading `-`, whitespace, control
  characters, and shell metacharacters, enforce ports 1–65535 and 6-digit pairing codes, and always run via
  argument arrays. Pairing codes and QR pairing passwords are redacted in `describeArgs`, scrubbed from any error
  text, and never stored, logged, or echoed in tool responses or audit records. The dashboard warns before
  connecting or pairing to a public IP; AI agent wireless tools (`connect_device`, `disconnect_device`,
  `pair_device`, `enable_wireless_adb`) are gated by the **Agent device control** permission and restricted to
  private IPv4 (`10/8`, `172.16/12`, `192.168/16`), link-local, IPv6 ULA (`fc00::/7`), Tailscale (`100.64/10`),
  mDNS serials, or a `host:port` the user already connected from the dashboard during the current server run,
  because untrusted app data could otherwise steer an agent to attach a foreign host that receives `adb reverse`
  traffic.
- USB → Wi-Fi handoff (`adb tcpip 5555`) leaves TCP/IP port 5555 listening on the phone's Wi-Fi interface until
  the phone is rebooted (or switched back with `adb usb`), so other hosts on the same network can probe or reach
  an already-authorized `adbd` listener. The dashboard always asks for confirmation explaining this before running
  `adb tcpip`, and `enable_wireless_adb` validates the phone-reported Wi-Fi IP against the agent host policy before
  enabling TCP/IP or connecting. Only enable TCP/IP mode on a trusted network.
- The SDK gateway (TCP, `127.0.0.1` only) requires a valid `hello` as the first line within 1 s, closes
  HTTP-looking requests (browsers can POST to localhost), rate-limits hellos and lines, caps line size and
  connections, and answers nothing (not even `welcome`) until the hello's PID is verified with `pidof` on the
  device it came from; every refusal looks the same, so a probe can't learn which app is being profiled. Each
  device with an inspect-only link (0.9.0) gets its own gateway listener, so a link is always tied to its device;
  only debuggable apps are linked that way, and an Inspect only asks the app Android reports in the foreground.
  The `adb reverse tcp:8700` mapping for inspect links exists only while someone inspects that device, and is
  never taken from (or removed for) another running Lionscope server.
- The dashboard and screen sockets have no password of their own: any process of any user on the same machine
  that can reach `127.0.0.1` can use them, including operating a mirrored emulator. That is no more access than
  the adb server on `127.0.0.1:5037` already gives local processes; do not run Lionscope on a machine you share
  with people you don't trust.
- Emulator access tokens are read from the emulator's discovery file and used only by the server; they are
  never logged or sent to the browser. The screen socket (`/ws/screen`) has the same Host/Origin checks, a
  size cap and an input rate limit. AVD names must match `emulator -list-avds` before anything is spawned, and
  an emulator this server didn't boot is shut down only after the user confirms it in the dashboard, and only through
  its own gRPC endpoint or `adb emu kill` on its serial (never a process signal).
- For physical devices, the scrcpy server jar is checked against its SHA-256 before every push, the command line
  on the phone is built from fixed presets (`max_size`, `max_fps`, and optional `video_bit_rate` from validated
  presets only — no raw dashboard values reach the device shell), and the phone process
  and adb forward are removed on every exit path. Video and device messages from the phone are size-checked.
  While mirroring starts, adb briefly forwards a local port to the phone; it is removed as soon as Lionscope is
  connected. If you run the adb server with `adb -a` (listen on all interfaces), that port is reachable from your
  network for that moment, so keep adb on its default loopback binding.
- The SDK only sends screen class names / aliases, frame timings and, with stalls enabled, stack frames of the
  main thread (class, method, file, line; with RxJava tracking also the Rx task's and consumer's class names and the
  frames of the call that subscribed the chain, and a coroutine's name in debug mode) and StrictMode messages, and
  only from debuggable builds. When you
  Inspect, it also sends the view tree, including the text on screen (never the text of password fields). Without
  the `adb reverse` mapping, another app on the device listening on `127.0.0.1:8700` could act as the server and
  receive that stream, including view trees if it asks for them: don't keep untrusted apps on a device you
  inspect with Lionscope.
- During a profiling session the SDK sends each Activity's saved-state size and, from 64 KB, the keys of its largest
  entries, the class names of their values and of the Fragments they belong to: never the values themselves.
- With the `io.github.risyadul.lionscope` Gradle plugin (unreleased) or `Lionscope.okHttpInterceptor()` in the app,
  the SDK sends, during a profiling session only, each HTTP request's method, URL, headers, timings, optional `lib`
  attribution label (protocol 16, from the build-time library table), and up to 64 KB of each text body. With the
  Gradle plugin active (`lionscope.network.okhttp = true` and `lionscope.network.httpUrlConnection = true`, the
  defaults), this includes third-party SDK OkHttp 4.x/5.x clients and `HttpURLConnection` / `HttpsURLConnection`
  requests opened via `URL.openConnection()`, `openConnection(Proxy)` and `openStream()`. Use
  `lionscope { network { excludePackages(...); excludeHosts(...) } }` to exclude specific third-party packages from
  automatic capture (skipping `HttpURLConnection` call sites and marking `OkHttpClient` instances constructed in
  those packages) or restrict selected hosts to metadata-only recording for both `HttpURLConnection` and OkHttp
  (request bodies are omitted when the original request host is excluded — a 307/308 redirect from a non-excluded
  origin resends a request body already captured for that origin — and response bodies are omitted whenever any
  known redirect hop is excluded). Negotiated device protocol 14 preserves original Network values, including
  credentials; older links retain credential redaction (see [Network](features/network.md)). The server still
  validates every field and its size. Copy cURL explicitly places the captured request, including credentials, on
  the clipboard; it never executes it.
  Unlike the other SDK data, network capture and mocks need proof that the listener on `127.0.0.1:8700` is the
  Lionscope server adb trusts: before welcoming the session's link, the server makes a random key for that app
  process and hands it over with `adb shell am broadcast` to the SDK's `LinkKeyReceiver`, which is guarded by
  `android.permission.DUMP` (only the shell and the system hold it, so no other app can set the key). The welcome
  then carries an HMAC-SHA256 of a fresh nonce from the SDK's hello under that key, and the SDK sends recorded
  requests and accepts mock rules only when it checks out. Before a verified profiling session connects, eligible
  debuggable main processes buffer cold-start OkHttp and `HttpURLConnection` exchanges in app memory only (never
  on disk) for up to 30 s from process start (anchored via `Process.getStartUptimeMillis()` on API 24+, falling
  back to buffer start on API 23), capped at 256 exchanges and 2 MiB total (text bodies up to 64 KiB each, honoring
  `excludePackages` and `excludeHosts`); on API 28+ process eligibility checks `LionscopeBuildInfo` against
  `Application.getProcessName()` with no `Context` or I/O, while API 23–27 buffers provisionally until
  `LionscopeInitializer` confirms the main process or the 30 s window expires. Buffered startup exchanges are
  flushed (marked `startup: true`) only into the first verified Protocol 16 profiling session within that window
  and are never sent to an unverified listener, an inspect-only link, or a pre-protocol-16 server; otherwise they
  are dropped from memory when the 30 s window ends. An app listening on that port in place of the server
  therefore gets no network data (live or startup), can't inject mocks and can't edit views (0.9.0); it can still
  receive the screens, frames, stalls and Inspector view trees described above. Requests are kept in memory only
  (10 minutes, 32 MB) and never written to disk; bodies — including startup request and response bodies — follow
  the enabled-by-default Network bodies permission (ADR 0004) and client restrictions. Mock rules are sent to the
  app only on its session link, are cleared when the session stops, and need enabled device-control permission
  when an agent sets them (they change what the app sees).
- Location (0.10.0): coordinates are checked (WGS 84 ranges) and sent to the device as fixed-point numbers in fixed
  commands. On a physical device the shell's mock-location permission is set only while Lionscope moves it and is
  restored to its previous mode afterwards. The dashboard's CSP allows images from `https://tile.openstreetmap.org`
  for the map, which the browser fetches (with the dashboard's origin as Referer, as OSM's tile policy asks) only
  while the Location panel is open.
- Storage (0.13.0) starts with read/write permissions enabled on a fresh installation. The dashboard Permissions
  menu and CLI can disable them live; choices are saved locally per server port. Reads cover SharedPreferences
  and registered Room databases; writes include conditional edits and explicit SQL mutations. It works only on a profiling session's link with
  the link proof above, and the SDK checks the consent the welcome gave it again. On device protocol 12 links, Storage values are original, including credentials,
  and editable from the dashboard or agents under the same read/write permissions. Older negotiated links keep
  v11 redaction and primary-key restrictions. Views and virtual/internal tables remain read-only; paging cursors are opaque tokens the SDK keeps, never key values. EncryptedSharedPreferences
  are not read. The row editor updates existing values and deletes by primary key, compare-and-set, through the app's own
  connection; v12 row updates can include primary-key columns, compare every
  edited field, and apply all changes in one transaction with database constraints intact. An edit names the app link its values were read from and is refused
  on another. The server keeps an audit of every edit (who, what, where, the outcome) without values, primary keys
  as digests, in memory only. Protocol 13 also accepts one validated SELECT/WITH or INSERT/UPDATE/DELETE from
  the dashboard Query console and MCP/CLI SQL tools, with independent SDK consent checks, technical table restrictions and bounded
  results on the same Room connection. SQL mutations have no compare-and-set or undo. Transaction/schema commands
  and ROLLBACK conflict behavior are refused. SQL text and literals never enter audit metadata; history is session
  memory only. There is no second connection. See [Storage](features/storage.md).
- Live view edits (0.9.0) reach only the app of the current Inspector snapshot, through the SDK link that captured
  it, and only views of that app's latest capture (by a key the SDK gives each View object; a recreated view gets a
  new one). They change what the app does (a disabled button enabled, a label rewritten), so the SDK applies them only
  on a link with the link proof above (a profiling session) and answers anything else `unauthenticated`. The dashboard sends one only when you commit a field; agents need enabled device-control permission. Values are
  checked against fixed bounds by the server and again by the SDK, edits are rate-limited per device (a burst of
  10, then 5 per second) and again by the SDK itself, which keeps at most 256, lets at most 8 wait for the main
  thread, and drops one whose connection ended before it ran. The SDK only calls the platform setters (and AppCompat's background tint),
  never other app code, though those setters can run the app's listeners; it never reads or sets the text of a
  password field, nor keeps it once a field it edited becomes one.
- Perfetto system traces (API 29+): binary `TraceConfig` protobufs are encoded with `protobufjs` (direct dependency
  pinned to 7.6.6) against a vendored subset of Perfetto v59.1 config and trace protos (Apache-2.0) under
  `server/src/perfetto/protos/`. Lionscope owns the config template and fills in only the validated target package
  (`atrace_apps`, never `"*"`) and a bounded `duration_ms` cap (`5 000–120 000` ms); no raw config text is accepted
  from callers. Lionscope never sets `persist.traced.enable`: when `traced` is off, capture fails with a typed error
  naming the command for the user to run themselves. Traces are written to the fixed device path
  `/data/misc/perfetto-traces/lionscope.pftrace`, pulled only after `/proc/<pid>` exits, capped at 128 MB per trace
  and 10 captures / 512 MiB total in a private persistent directory, and removed (API 30+) or
  overwritten with a ~0.1 s minimal trace (API 29) on the device. `capture_system_trace` requires **Agent device
  control**; `get_system_trace` is read-only and never exposes host paths. The local HTTP routes
  (`/api/system-trace`, `/api/system-trace/prepare`, `/api/system-trace/start`, `/api/system-trace/stop`, and
  `GET /api/system-trace/:id/export.pftrace`) are dashboard routes guarded by exact loopback Host/port,
  `Sec-Fetch-Site: cross-site` refusal, and allowed Origin checks (consistent with the local-trust model above) and
  are not gated by the agent device-control permission. Parsing runs Perfetto's native
  `trace_processor_shell` (v59.1, Apache-2.0, ~15 MB) one-shot in a child process with `--no-agent`, a clean
  environment, a 10 s timeout, and an 8 MB per-capture parsed row cap (never long-lived HTTP server mode).
  `trace_processor_shell` is downloaded over HTTPS only after a one-time user confirmation in the CLI
  (`lionscope trace-processor install`) or the settings-guarded endpoint
  `POST /api/system-trace/trace-processor/download` (`X-Lionscope-Settings: 1`, loopback Host, allowed Origin,
  `{"confirm": true}`), never silently and never on an agent's request. Every download and execution is verified
  against exact byte size and pinned SHA-256 before running; `LIONSCOPE_TRACE_PROCESSOR` overrides the cache and
  skips downloading.
- Android CLI traces require API 31+ and a debuggable or shell-profileable package. This grants no SDK access.
  The server passes allowlisted options and validated activity names as arguments with metrics disabled.
  It attempts to terminate owned profiler sessions on cancellation, session stop, emulator shutdown and
  server shutdown, and checks for stale sessions for its port at startup. Treat Compose labels as untrusted.
  Raw traces may include other processes. Trace files and atomic metadata sidecars persist under
  `artifacts/traces/` in the state directory (directory mode `0700`, files `0600`, no symlink following).
  Pin changes require the settings header. Reports keep local trace IDs and omit them from portable exports.
- Perfetto trace export (`GET /api/system-trace/:id/export.pftrace`): appends Lionscope `TrackEvent` packets
  (builtin `CLOCK_MONOTONIC`, Lionscope's own packet sequence id, `"Lionscope Screens"` process track, and
  per-thread `"Lionscope"` child tracks for non-sectioned SDK spans, skipping spans already emitted as `android.os.Trace`
  sections) to the stored device `.pftrace` bytes. Database span names inside the export follow the **Storage read**
  permission (and `X-Lionscope-Storage-Read: 0`). Responses set `Cache-Control: no-store`,
  `Cross-Origin-Resource-Policy: same-origin`, `Content-Disposition: attachment`, and an
  `X-Lionscope-Export-Notice` disclosure header. **Export contents:** the exported `.pftrace` includes the raw
  device trace bytes without cross-process filtering in v1, so it contains kernel scheduler (`sched`), `binder`,
  `system_server`, and process-list metadata from other processes on the device alongside the profiled app's slices
  and Lionscope tracks. Review before sharing an exported trace file. See [System traces](features/system-trace.md).

Permission administration (`/api/permissions`) requires an exact loopback Host/port and a custom settings
header. Mutations additionally require JSON, an allowed dashboard Origin when present and at most 4096 bytes.
CLI clients send no Origin. The server validates and serializes updates, persists private boolean-only choices,
then changes enforcement and broadcasts state. The SDK receives existing version-gated config messages; no
server restart or link replacement is needed. Requests already executing may finish; disabling permission
does not undo a mutation. See [Configuration](configuration.md#permissions).

## Session recording

Automatic session recording under `${LIONSCOPE_STATE_DIR:-~/.lionscope}/reports/sessions/` is enabled by
default and can be disabled per port with `--disable-session-recording` or per run with
`LIONSCOPE_RECORD_SESSIONS=0`. Recording directories use `0700` permissions, session and setting files
(`<sessionId>.meta.json`, `<sessionId>.jsonl`, `<sessionId>.import.json`, `<port>.recorder.json`) use `0600`, and file operations
enforce symlink-safe flags (`wx` / `O_EXCL` for exclusive creation and `O_NOFOLLOW` where supported by the OS).
Recordings never write HTTP bodies or headers (even when network bodies are enabled), Storage values, Logcat
text, or raw stack traces. URL-like tokens inside recorded span, visit, screen, library and method labels are
redacted to sanitized `host/path/{id}` templates without query strings, fragments or userinfo, and credential-like
`name=value` values and `Bearer`/`Basic`/`Token` credentials in labels are masked, at record time and again on import.
In `db` span labels each URL is instead replaced with `{url}`, in one linear pass: each replaced span runs from the
scheme before a `://` (or the `://` itself when no scheme precedes it) to the next ASCII whitespace (space, tab, LF,
VT, FF, CR) or the end of the label. Every other character, including non-ASCII Unicode spaces and zero-width format
characters, stays inside the span and is replaced. Text before the scheme is kept, and SQL without `://` is
unchanged. A raw unencoded ASCII space inside a URL (not valid in a URL) ends the span, so the text after it is
kept. Storage read permission only decides
SQL masking: whenever it is
disabled, `db`/SQL span labels are masked (`[hidden: storage read disabled]`). Header free text (title, app version
name, SDK version, device model) only gets the credential masking: URLs there keep their path, other query values and
fragment, and a title set with Rename (`PATCH`) is stored without credential filtering (outer whitespace trimmed). Exports contain exactly the stored data. See [Configuration](configuration.md#session-recording).

The Reports HTTP API (`/api/reports/sessions`, `/api/reports/sessions/:id`,
`/api/reports/sessions/:id/visits/:visitId/detail`, `/api/reports/sessions/:id/export`, and `/api/reports/import`)
requires an exact loopback `Host`/port (`localhost`, `127.0.0.1`, or `[::1]` at the server's own port), refuses
`Sec-Fetch-Site: cross-site` and foreign `Origin` headers, and responds with `Cache-Control: no-store` and
`Cross-Origin-Resource-Policy: same-origin`. Mutations (`POST`, `PATCH`, `DELETE`) require
`X-Lionscope-Report: 1`; JSON mutations (`PATCH`, `POST /api/reports/import`) also require
`Content-Type: application/json`, enforce streaming body caps (`64 KiB` metadata patches, `8 MiB` session imports
returning `413` with `Connection: close`), and time out stalled request bodies after `10 s` (`408`). Session IDs
are decoded and validated against `RECORDED_SESSION_ID_PATTERN` with strict directory containment; store reads and
writes enforce `0700`/`0600` permissions, `O_NOFOLLOW`, and atomic exclusive `.tmp` + `rename` writes, and export
filenames are sanitized before setting `Content-Disposition`. Imported single-JSON `RecordedSessionV1` files are
validated against the R1 schema, bounds, and SQL/DB storage-privacy rules (rejecting unmasked SQL or unhidden `db`
labels when `privacy.storageRead` is `false`), re-redacted with R1 write-time URL/label redaction (templating URLs to
`host/path/{id}` without queries, fragments, or userinfo, replacing URLs in `db` labels with `{url}`, redacting
credentials, masking `db`/SQL labels per
`header.privacy`, and dropping unreferenced label entries) and the recorder's free-text redaction of the header's
title, app version name, SDK version, and device model before writing to disk, assigned a fresh server session ID
(normalizing `status: "recording"` to `"interrupted"`), tagged with a `<sessionId>.import.json` marker sidecar (`0600`),
and checked against the `30`-session / `256 MiB` retention quota. The session currently recording is strictly read-only (`GET` and `POST .../export` succeed without mutating it; `PATCH`,
`DELETE`, and quota eviction never modify or delete active or kept sessions). Live, Reports and Artifacts share `index.html` under the dashboard CSP.
Missing assets, API requests and unsafe paths stay outside the SPA fallback.

## JVM heap dumps

Heap capture can pause the app. Raw dumps can contain credentials, personal data and every live object,
including data hidden by other inspector settings. They stay outside Reports and session exports.
Agent device control gates `capture_heap_dump`. The read-only `get_heap_dumps` returns metadata and
structural summaries. HPROF scanning skips string payloads.
The server in the macOS app can pass its validated read-only file descriptor to the bundled Rust
reader. The executable has a fixed location inside the app. No capture path, device text, shell or
environment override selects it. The server caps its output at 1 KiB, validates the summary and kills
the reader on timeout or cancellation. Perfetto class names are untrusted app data.

The local `/api/heap-dumps` routes require the server's loopback Host and port, reject cross-site requests
and check supplied origins. Mutations require `X-Lionscope-Heap: 1` and accept at most 4 KiB.
Downloads are same-origin, no-store attachments with an `X-Lionscope-Export-Notice` warning. Review raw
files before sharing. Deleting a capture does not remove previously downloaded copies.
