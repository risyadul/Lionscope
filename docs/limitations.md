# Known limitations

- **Main process only.** Only the process named after the package is profiled. Secondary processes (`:remote`
  services, WebView sandboxed renderers) are not included in CPU, memory or logcat, and the SDK does not start
  in them. Their crashes are: `get_crashes` covers the package's process and its `<package>:*` processes.
- **`gfxinfo` only sees UI-toolkit frames.** In ADB-only mode, frames come from `dumpsys gfxinfo`, which only
  sees frames drawn by Android's UI toolkit (HWUI). Content rendered into a `SurfaceView` or `TextureView`
  (video, camera, maps, games, Flutter) isn't counted, so 0 FPS can mean "no UI frames were drawn", not that the
  app is frozen.
- **Debuggable builds are slower.** Numbers measured on a debuggable build are slower than release. Use
  Lionscope to find _where_ the problem is; use Macrobenchmark or production monitoring for absolute numbers.
- **500 ms screen attribution.** SDK frames are aggregated into 500 ms buckets, and each bucket is attributed
  to the screen that was on top at its end. Frames from the last moments of a screen transition can be counted
  towards the next screen.
- **Stall detection is sampled.** The watchdog works in about 50 ms steps, so durations are approximate and a
  block only slightly over the threshold can be missed. Time a tick waits in the main queue behind other work
  counts as blocked time.
- **Origins have blind spots.** A coroutine's launch site is not known (Android has no coroutine debug probes):
  the origin names the continuation that resumed, and its name only in kotlinx.coroutines debug mode. An Rx
  chain subscribed before the session started, or whose `observeOn` is subscribed on another thread than the one
  that called `subscribe` (an `observeOn` above a `subscribeOn`), has no subscribe site; only `observeOn` chains
  get one. Work run by `Dispatchers.Main.immediate` or a trampoline runs inside whatever message was dispatching
  and is attributed to that.
- **Obfuscated SDKs keep their names short.** When a stall's culprit is a third-party SDK shipped with R8 or
  ProGuard, its frames read like `com.vendor.internal.b.a (SourceFile:22)`: the package says which SDK blocked
  the main thread, but the line number does not point at readable source.
- **StrictMode shares the app's policy.** Detections Lionscope adds follow the penalties of the app's own base
  policy, so they can add lines to logcat (e.g. `penaltyLog`). Apps with their own `penaltyListener` are detected
  by a heuristic that cannot see every listener. Network violations are reported only when the app's policy
  permits network on the main thread.
- **Compose in the Inspector** needs a debug build that is not minified, compiled with Compose source information
  (the default), and composed after the SDK started. Composables are only those called from your code (and from
  libraries other than androidx Compose, Material and Navigation); a composable that lays nothing out (an effect, a
  `Dialog` call, a provider) has no node of its own, and a `Dialog`'s content appears in the dialog's window.
- **Compose spans need `includeTraceMarkers` and can conflict with `runtime-tracing`.** Per-screen Compose spans and
  per-composable counts rely on Compose runtime's internal `Composer.setTracer(CompositionTracer)` API (runtime
  1.2.0+, `@InternalComposeTracingApi`, detected at runtime) together with Compose compiler 1.3.0+ trace markers
  (`includeTraceMarkers`, enabled by default in the Kotlin Compose compiler plugin) inside an instrumented build
  (the `io.github.risyadul.lionscope` Gradle plugin). If an app or module turns `includeTraceMarkers` off (for
  example `composeCompiler { includeTraceMarkers.set(false) }` or `traceMarkersEnabled=false`), uses a Compose
  compiler below 1.3.0, or runs on Compose runtime below 1.2.0, composables from that module emit no `compose` spans
  on the Timeline or in Visit Summary main-thread self time, no per-composable counts or durations in per-visit
  `methodStats`, and no Compose `android.os.Trace` sections during Perfetto capture; because the Gradle plugin's
  method-probe pass intentionally skips `@Composable` functions, they do not fall back to `method` spans either
  (composition work in that module is only visible indirectly inside enclosing non-composable spans or Perfetto
  frame slices). `Composer.setTracer` stores a single process-wide tracer with no public chaining API: when an app
  tracer or `androidx.compose.runtime:runtime-tracing` installs before `LionscopeInitializer`, Lionscope reads the
  existing tracer reflectively (supported on Compose runtime 1.2.1–1.9.2) and chains callbacks to it, logging one
  warning under tag `Lionscope` if the reflective read fails and installing without chaining; if `runtime-tracing`
  or another library calls `Composer.setTracer` _after_ `LionscopeInitializer`, it replaces Lionscope's tracer and
  Lionscope records no Compose spans or per-composable counts. Whether newer recomposition tracing in
  `runtime-tracing` 1.13.0+ changes that conflict has not been verified. Spans record composables at or above the
  1 ms semantic threshold (attaching the current screen `visit` when started on the main thread during an active visit)
  while per-composable counts include sub-threshold invocations (up to 4 096 distinct composables per process, merged
  into each visit's top 200 `methodStats` rows; Compose overflow flags `truncated` without inflating method-probe
  `calls` or `untracked`). If an aborted composition (for example Live Edit error recovery) throws without calling
  `traceEventEnd`, Lionscope unwinds the leaked frames and clears buffered phantom parent references on the next
  main-thread Looper turn or `ScreenTracker` resolution, on a recording restart, or after 5 s of idle open-frame age
  once recording has turned off (never while recording is active, so slow compositions longer than 5 s keep their root
  span and parent links). Because deferred resets intentionally drop stack entries without calling
  `Trace.endSection()`, an off-recording expiry or recording-restart epoch reset of a still-live composition can leave
  its outer `android.os.Trace` sections open during a systrace or Perfetto capture.
- **Live edits are for Views only.** Composables are read-only (their values come from code on every
  recomposition), and an edit lasts until it is reverted, the app sets the property itself or the view is
  recreated.
- **Layout times are a lower bound.** In the API 29+ `LayoutInflater.Factory2` tracker (`Layouts` tab), parser setup is
  not measured, nested `<include>`s are counted in their parent and also on their own, and only inflation on the main
  thread through an AppCompatActivity's inflater is seen (layouts inflated on a background thread, from an
  application-context inflater, or by Compose are not). With the Gradle plugin's `semantic.inflate` call-site hooks
  (`LayoutInflater.inflate` and `Activity.setContentView`), Protocol 16 timelines capture `inflate` spans on API 23+
  including background inflaters and plain Activities (spans shorter than the 1 ms semantic threshold are omitted, and
  Compose stays separate).
- **Semantic hooks coverage and limits.** With the Gradle plugin (`lionscope { semantic { sqlite; inflate; images } }`),
  SupportSQLite hooks cover `androidx.sqlite.db.framework.FrameworkSQLiteDatabase` and `FrameworkSQLiteStatement` (Room
  2.x and direct SupportSQLite callers), suppressing Lionscope's own Storage Inspector and Query Console statements
  (while keeping the app's Room `onCreate`, migration, and `onOpen` callbacks visible if the inspector triggers a
  database's first open). A SQLite lexical scrubber removes `--` line comments and `/* ... */` block comments, replaces
  both single-quoted string literals (`'...'`, including `''` escapes and `X'...'`/`x'...'` hex blobs) and double-quoted
  tokens (`"..."`, including `""` escapes — Android SQLite accepts double-quoted strings as literals, whereas Room uses
  backticks for identifiers) with `?` before truncating SQL names to 256 characters (scanning up to 16 KiB and never
  emitting characters from unterminated or scan-truncated literals/comments), and scrubs unquoted URLs,
  `Bearer`/`Basic`/`Token` credentials, and sensitive `key=value` pairs via `HttpRedaction.redactFreeText`; bound `?`
  arguments never reach the span name, `` `backtick` `` and `[bracket]` identifiers, numeric literals, and unquoted
  table/column names are kept, and the server hides all `db` span names unless the Storage read permission is enabled. Raw `android.database.sqlite.SQLiteDatabase` callers and Room 3 /
  `SQLiteDriver` connections are not hooked in v1 (on API 31+ Perfetto captures they still appear through the platform
  `database` category). Because Android populates `SQLiteCursor` windows lazily, `FrameworkSQLiteDatabase.query` times
  `rawQueryWithFactory` rather than subsequent `Cursor` reads (cursors are not wrapped, preserving `SQLiteCursor` /
  `AbstractWindowedCursor` casts), whereas `execSQL`, `insert`, `execute*`, and `simpleQuery*` time full SQLite
  execution. For inflation, Compose's `ComponentActivity.setContent` invokes `setContentView(ComposeView, …)` and can
  emit a `setContentView(ComposeView)` span when it exceeds 1 ms. Image-loading hooks cover Glide 4.13+
  (`GlideBuilder.build(...)` global `RequestListener` paired by `(request, target)` identity via
  `SingleRequest.experimentalNotifyRequestStarted` and `SingleRequest.cancel()`), Coil 2.x
  (`coil.ImageLoader$Builder`), and Coil 3.x (`coil3.ImageLoader$Builder`). Glide 4.11 lacks `ExperimentalRequestListener`
  and `experimentalNotifyRequestStarted` and Glide 4.12 lacks `experimentalNotifyRequestStarted`, so Glide 4.11 and 4.12
  degrade safely with no crash and no `image` spans. Cleared or paused Glide requests drop their pending start via
  `SingleRequest.cancel()` and emit no span, restarted requests replace any prior start for the same request, and
  already-complete memory-cache restarts (`SingleRequest.begin` `COMPLETE` path) have no pending start and are skipped
  without affecting other in-flight requests. When a Glide `ThumbnailRequestCoordinator` starts a thumbnail and full
  request with the exact same target and model, the fallback pairs last-in-first-out (start times differ by microseconds).
  Semantic spans shorter than the semantic threshold (default 1 ms) are
  dropped.
- **Screen mirroring.** Emulators need a discovery file with a gRPC port and token (tested with emulator 36.6).
  Host-side emulator H.264 mirroring requires a working `ffmpeg` (`LIONSCOPE_FFMPEG` or on `PATH`) with
  `h264_videotoolbox`, `h264_nvenc`, `h264_vaapi`, `h264_qsv`, or `libx264` and a browser with WebCodecs
  (`localhost`); otherwise emulator mirroring falls back to gRPC `PNG`. AVDs have no mouse, so the wheel
  scrolls with a short touch drag, and typed keys are reliable for printable
  ASCII (the emulator may drop other characters); use paste for anything else. Physical devices need a browser
  with WebCodecs H.264 decoding, and rotating from the dashboard only works where the app allows rotation; the
  mirrored video is the phone's own encoder output, so quality and latency depend on the phone. The discovery locations for Linux and Windows follow Android Studio's and have not
  been tried on those systems yet.
- **Dual USB and Wi-Fi listing.** A physical phone connected over both USB and wireless ADB at the same time is
  listed twice in the device picker (once per adb transport); Lionscope does not merge duplicate transports.
- **Screen sleep on battery over Wi-Fi.** Physical-device mirroring passes scrcpy's `stay_awake=true`, which uses
  Android's `stay_on_while_plugged_in` setting and only keeps the display awake while the phone has USB or AC
  power. On battery over Wi-Fi, Android turns the screen off at its normal display timeout and the H.264 stream
  pauses until you wake the phone (or press Power / Back in the Device column).
- **mDNS discovery reliability.** `adb mdns services` reliability varies across Android platform-tools versions
  and host networks (particularly on macOS or networks blocking multicast). If QR pairing or nearby device
  discovery does not find your phone, use **Pair with code** and manual `IP:port` connect instead.
- Memory uses `dumpsys meminfo --local`: the same App Summary numbers, without asking the app to dump its
  runtime stats (which would force a GC on every poll). It still costs ~0.3–2 s, so memory is sampled every 3 s.
- Jank follows Android's own definition on API 31+ (frame finished after its deadline); "slow" frames are those
  longer than one vsync interval. Below API 31 the vsync period is inferred from frame timestamps, so 90/120 Hz
  devices are measured correctly. Some OEM builds (e.g. HyperOS on Xiaomi, Android 15) set vendor flag bits on
  normal frames and swap the `FrameInterval` / `FrameStartTime` header labels; the parser handles both.

- **Saved state is measured, not predicted.** The limit is the binder buffer shared by the whole process (1 MB),
  so a failure can come below the measured size when other calls are in flight, and the parcel size in the failure
  is a little larger than the report (the call's own fields). The breakdown lists at most 30 keys of 1 KB or more,
  12 levels deep. Fragment classes come from androidx.fragment's state; a state that another library parcels
  as its own type is listed as one value. The SDK's posted measurement before API 29 was checked on API 23 and 28
  (not 24-27): it runs after the save and before the stop is reported. API 23 profiling uses a `ps` fallback for
  process discovery and legacy `threadtime` logcat with a device-clock probe; newer APIs use epoch/PID filtering.
  SDK FrameMetrics and UI-helper tree operations require API 24.
- **Network capture coverage and limits.** With the `io.github.risyadul.lionscope` Gradle plugin (unreleased), both
  OkHttp 4.x/5.x clients (including clients built inside third-party SDKs, Retrofit, Ktor's OkHttp engine, and
  Coil/Glide's OkHttp integrations) and `HttpURLConnection` / `HttpsURLConnection` requests opened via
  `URL.openConnection()`, `openConnection(Proxy)` and `openStream()` (including `kotlin.io` helpers such as
  `URL.readText()` and third-party SDKs) are captured automatically without adding `Lionscope.okHttpInterceptor()`
  (without the plugin, only `OkHttpClient` instances with `Lionscope.okHttpInterceptor()` are seen); non-HTTP URLs
  (`file:`, `jar:`, `content:`) pass through untouched. Shaded OkHttp copies under another package, OkHttp 3.x
  (4.12 and 5.4 are tested), Cronet, Ktor's CIO engine, WebView, gRPC's own transports, native code, and
  `HttpURLConnection` opened inside Android platform classes or through reflection are not captured. Automatic
  capture includes third-party SDK traffic unless excluded with `lionscope { network { excludePackages(...);
excludeHosts(...) } }`. On protocol 16 links `lib` attribution uses Retrofit's `Invocation` tag or the caller
  stack against `LionscopeLibraries` and stays omitted for unattributed async OkHttp calls. For OkHttp,
  `excludePackages` marks clients constructed inside the excluded packages (and clients derived from them via
  `newBuilder().build()`, even from app code; conversely, `appClient.newBuilder().build()` inside an excluded
  package marks the derived client excluded while keeping `appClient` captured). It does not exclude a shared or
  DI-provided `OkHttpClient` built outside those packages, nor a default `OkHttpClient` created internally by
  Retrofit (`Retrofit.Builder().build()` without passing a client) or other wrappers outside the excluded prefix
  (use `excludeHosts` to silence bodies for those endpoints). For OkHttp,
  a request body is captured only when it can safely be written twice (not one-shot or duplex, with a known length
  up to 1 MB); `HttpURLConnection` tees output streams directly (including chunked and fixed-length streaming modes)
  up to 64 KB. Bodies are captured up to 64 KB and only for text types; Brotli and zstd bodies are not decoded. A
  response the app closes before its end is shown as truncated. For OkHttp, a response whose body the app never
  reads to the end or closes stays pending; `HttpURLConnection` exchanges stay open until stream close or
  `disconnect()` so late body reads after reading `responseCode`/headers are still captured within 15 s. While the
  session is live, a lazily started daemon `ReferenceQueue` reaper finalizes garbage-collected wrappers/streams without
  further traffic, and still-reachable headers-only exchanges finalize after a 15 s idle timeout with headers timing and
  `text = null` (streams opened later pass through uncaptured). Pending `HttpURLConnection` exchanges are capped at 64,
  and session end clears remaining pending exchanges locally so abandoned connections do not leak memory or open `api`
  spans; exchanges still pending when the session stops may not reach the server (the server stops accepting lines after
  sending `bye` and ends the network store before closing the link, marking them `lost`). Abandoned opened streams
  record the timestamp of their last read rather than reap time. When
  the 64-entry cap is exceeded, finished and oldest idle (unopened) exchanges are finalized first; only when more
  than 64 active open streams run concurrently is the oldest active stream finalized early with its partial body
  marked truncated. For `excludeHosts`, request bodies are gated on the original request host (because `httpRequest`
  is sent before any redirect response arrives, a 307/308 redirect from a non-excluded origin to an excluded host
  resends a request body already captured for that origin); response bodies are omitted whenever an exchange touches
  an excluded host across redirects (OkHttp inspects every redirect hop via `priorResponse`, while
  `HttpURLConnection` inspects the initial and final redirected host when redirects are followed internally). Mocks
  are applied by the OkHttp interceptor itself, so they answer only OkHttp requests that go through it (never
  `HttpURLConnection` and never when a manual interceptor was added with `addNetworkInterceptor`). Linked `api`
  semantic spans follow the 1 ms semantic span threshold (`RecorderConfig.semanticThresholdNs`), so exchanges shorter
  than 1 ms (for example zero-delay `respond` mocks or local cache hits) are dropped from the span timeline while
  remaining in the Network listing and falling back to wall-clock matching in per-screen summaries. When another
  bytecode APM plugin (such as Firebase Performance) is applied before Lionscope and instruments
  `URL.openConnection()`/`openStream()` first, Lionscope skips those already-instrumented sites to avoid
  double-wrapping and lists them under missed call sites in `lionscopeReport<Variant>`.
- **Storage scope, Room 3, driver databases, and library attribution.** Storage edits are checked on API 28 and Room
  2.7.2 only (other API levels, physical devices and Room 2.6.x runtime runs have not been tried; automatic Room
  registration is hooked on Room 2.5–2.8 and runtime-verified on Room 2.7.2 on API 28 and API 36 emulators). Room 3
  (`androidx.room3`) and Room 2.7+ databases built with `setDriver` (`SQLiteDriver`) are not supported in v1: Room 3 is
  left unhooked and reported in the plugin's build report with no error, and `setDriver` databases are listed as
  `unsupported:driver`. Databases opened directly with `SQLiteDatabase` or `SQLiteOpenHelper` without Room are not
  registered. Library-owned Room 2.x databases (such as WorkManager's) are read-only in v1 (`read_only:library`).
  Automatic library attribution uses the longest package prefix from `LionscopeLibraries`, so an app database in a
  package an external dependency also uses can be marked as a library database and read-only; registering it explicitly
  with `Lionscope.trackDatabase(name, db)` keeps it app-owned, writable, and non-evictable. Tables in a deferred
  foreign key are read-only, and edits are refused while the app leaves `PRAGMA defer_foreign_keys` on; any Lionscope
  read or edit switches that pragma off (see
  [Storage](features/storage.md#editing)).
- **App startup classification, cross-source linking, and phase granularity depend on the source and Android API.**
  Without the SDK, an activity `Start proc`, or an attached `am start -W`, an ADB `Displayed` line cannot distinguish
  cold, warm, or hot (and service/broadcast/provider `Start proc` lines stay `unknown`), so Lionscope marks it `unknown`
  rather than guessing. Rows are stored per source and linked at read time only when exactly one ADB cold row and one
  SDK cold row share the same PID and `/proc` start ticks (`processStartTicks`); warm, hot, missing-token, or ambiguous
  rows stay separate and summary medians are computed per source so system and in-app clocks are never mixed. On API
  24–34 the SDK reports `providers_and_app` as one combined phase (process start to first main-queue turn after
  `Application.onCreate`); splitting `process_init`, `content_providers`, and `application_on_create` uses
  `ApplicationStartInfo` on API 35+. On API 23 `Process.getStartUptimeMillis()` is unavailable, so the SDK falls back
  to `LionscopeInitializer` uptime. Startup numbers from debuggable builds are slower than release; compare runs before
  and after a change rather than treating them as release budgets (see [App startup](features/startup.md)).
- **Method probes, coarse-clock accuracy, and ticker CPU cost.** When the Gradle plugin instruments a debuggable
  variant, app/local code, `include` packages, and boundary methods of non-skipped libraries use `System.nanoTime()`
  (2 ms default threshold), while non-boundary third-party methods in `extended` / `all` and `deep` packages use
  a daemon coarse clock (16 ms default threshold) so their spans are approximate and do not land to the nanosecond
  on Perfetto slices. On a physical Xiaomi 12T (Android 15, API 35), coarse-clock lag stayed under 10 ms through
  `p999` (`3.01 ms` p99, `5.22 ms` p999) with loaded maxima up to `13.32 ms` (still below the 16 ms threshold); on
  the API 31 emulator, `Thread.sleep(1)` overslept by ~40 ms. While recording is active (during a session or the 30 s
  startup window once a coarse probe runs), the 1 ms coarse-clock ticker consumed `5.54–7.10 %` of one core while
  idle (`4.54–6.32 %` under load) on the Xiaomi 12T (versus `0.24–3.54 %` on emulators); it stops completely outside
  sessions, and raising its sleep interval (for example to 2 ms) is left as a future tuning option once measured on
  physical hardware. In `boundary` scope, library work running in lambdas, coroutines, or classes without an
  `android.*`, `androidx.startup.Initializer`, or JDK task supertype is not probed; in `extended` scope, skipped
  packages (`androidx.`, `com.google.android.material.`, `com.google.protobuf.`, `okio.`, and base runtime skips)
  are never probed even at boundary methods unless opted into `deep`. The session-end overhead note (`"at least ..."`) is a warm-JIT lower bound and
  excludes cold-start class-loading, DEX growth, and fixed SDK initialization time.
- **Perfetto system traces require API 29+, and API 29–30 has no FrameTimeline or app-against-system jank
  attribution.** API 28 and older devices use the SDK-only timeline. On API 29–30 (Android 10–11),
  `android.surfaceflinger.frametimeline` does not exist: jank counts come from the SDK's FrameMetrics (with frame
  deadlines inferred from timestamps) rather than Perfetto, there is no app-against-system jank attribution, and
  Perfetto provides only CPU-side frame breakdowns (`Choreographer#doFrame` → `DrawFrame`), thread states, GC and
  app sections. Lionscope never enables `persist.traced.enable` automatically; on Android 10 phones where `traced`
  is off by default, you must run `adb shell setprop persist.traced.enable 1` yourself. API 29 capture has been
  verified on Google APIs emulators only — a real non-Pixel Android 10 phone with `traced` off has not yet been
  verified (do not assume OEM Android 10 support until that check completes). On emulators, SurfaceFlinger jank
  dominates both FrameTimeline and FrameMetrics, so emulator jank counts are not representative of physical devices.
  See [System traces](features/system-trace.md).
