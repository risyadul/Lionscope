<!-- docs:added -->

# The SDK

Adding it is in the README: [Adding the SDK](../README.md#adding-the-sdk-optional-debug-builds-only). This page has
the rest.

<!-- /docs:added -->

**Screen names.** By default a screen is named after its class (`CheckoutActivity`, `HomeFragment`). If the
Activity or Fragment has a public zero-arg `getScreen()` that returns an object with a non-blank String
`value` (`getScreen()?.value`, e.g. an enum implementing a `ScreenName` interface), that alias is used instead.
The sample app's `ScreenName.kt` is an example of this convention; the SDK reads it through reflection, so no
shared interface is required.

**Navigation Compose.** A single-Activity Compose app is one Activity to the SDK. With the
[Gradle plugin](#gradle-plugin-iogithubrisyadullionscope) (unreleased), AndroidX Navigation 2.7+ (`rememberNavController()`,
`NavHostController`, `NavHostFragment`, custom `NavHostController` subclasses, and nested `NavHost`s) is tracked
automatically without any app code (existing manual calls stay safe and deduplicated; disable with
`lionscope { navigation { autoTrack.set(false) } }`). Without the plugin, tell the SDK about your `NavController`
manually so every destination becomes a screen (the Screens lane, per-screen jank, stalls, the Inspector's screen
and owner):

```kotlin
val navController = rememberNavController()
Lionscope.trackNavigation(navController) // once per controller; repeated calls are free (not needed with the plugin)
NavHost(navController, startDestination = "catalog") { /* ... */ }
```

The screen is the destination's **route pattern**, never its arguments: `product/{id}` (query placeholders are
dropped from the name), or for a type-safe route its class name (`ProductDetail`); a `dialog()` destination is a
dialog. It applies while no Fragment of your app is on top (including for `NavHostFragment`), and with nested
NavHosts the innermost shown one wins (tracked automatically by the plugin, or call `trackNavigation` on each
without it). A controller created before the SDK is installed (before `LionscopeInitializer`) is ignored, as an
early manual call is, and a controller that is never shown in a resumed Activity is harmless. `lionscope-noop` has
the same call and hook ABI stub, so release builds compile unchanged. In Kotlin Multiplatform
(Compose Multiplatform with `org.jetbrains.androidx.navigation:navigation-compose`), the SDK is an Android
dependency; without the plugin, call it from `androidMain`, e.g. through an `expect`/`actual` function:

```kotlin
// commonMain
@Composable expect fun TrackNavigation(navController: NavHostController)
// androidMain
@Composable actual fun TrackNavigation(navController: NavHostController) = Lionscope.trackNavigation(navController)
// iosMain (and other targets)
@Composable actual fun TrackNavigation(navController: NavHostController) = Unit
```

Voyager and Navigation 3 are not tracked yet.

SDK details: minSdk 23 (frame metrics need API 24), Java 8 bytecode, Kotlin metadata 2.0, no runtime
dependencies besides `androidx.startup` (`androidx.fragment`, Compose UI, Navigation and the Kotlin stdlib come
from the host app, and are only used when it has them).
Demo app: [`android-sdk/sample`](../android-sdk/sample).

**Network (optional).** Add `Lionscope.okHttpInterceptor()` to the
app's `OkHttpClient` (Retrofit, or Ktor's OkHttp engine) to get the
[Network tab and mocks](features/network.md). OkHttp 4.x or 5.x comes from the app.

**Storage (optional).** Preferences are discovered automatically. With the Lionscope Gradle plugin applied, Room 2.x
databases (including multiple app databases, in-memory databases, and library databases such as WorkManager's, which
are read-only in v1) are registered automatically without per-database setup code. Without the plugin, or to give a
database a custom name, register each Room instance explicitly:

```kotlin
val db = Room.databaseBuilder(context, ShopDatabase::class.java, "shop.db").build()
Lionscope.trackDatabase("shop.db", db)
```

Manual `Lionscope.trackDatabase` calls replace any automatic entry for the same instance so the manual name wins and
the database is listed once. Lionscope uses that app-owned connection; Room remains an optional host dependency. Room
3 (`androidx.room3`) and `SQLiteDriver` (`setDriver`) databases are not supported in v1. Start the server with Storage
read permission and, for edits or SQL mutations, write permission. See [Storage](features/storage.md) for setup, Query
console behavior and the API/Room versions verified so far.

**Startup (automatic + optional hooks).** Cold, warm and hot launch milestones (process start, providers/app bind,
first `Activity.onCreate`, first rendered frame / TTID, and `ComponentActivity` `FullyDrawnReporter` / TTFD) are
captured automatically and replayed once the SDK connects. Call `Lionscope.reportFullyDrawn()` if your app reports
readiness without `FullyDrawnReporter`, or `Lionscope.markStartupMilestone("di_ready")` to add custom milestones
to the active startup run. Both exist in `lionscope-noop`. See [App startup](features/startup.md).

## Gradle plugin (`io.github.risyadul.lionscope`)

> **Unreleased:** The Gradle plugin is implemented in `android-sdk/lionscope-gradle-plugin` and will be published to
> the Gradle Plugin Portal starting with the next release (it is not published under `0.14.0`). Until then, use the
> manual `debugImplementation` setup in the [README](../README.md#adding-the-sdk-optional-debug-builds-only), or consume
> the plugin from a local checkout via `includeBuild`.

Apply `io.github.risyadul.lionscope` to Android application modules (`com.android.application`, AGP 8.0+; verified on
AGP 8.0, 8.9.1 and 9.x). Library modules cannot apply the plugin; apply it to the consuming app module instead.

```kotlin
// settings.gradle.kts (dependencyResolutionManagement.repositories)
maven { url = uri("https://jitpack.io"); content { includeGroup("com.github.risyadul.Lionscope") } }

// app/build.gradle.kts (from the next release)
plugins {
    id("com.android.application")
    id("io.github.risyadul.lionscope") version "<version>"
}
```

What the plugin does today (automatic OkHttp 4.x/5.x and `HttpURLConnection` capture, network exclusions, automatic
AndroidX Navigation 2.7+ tracking, automatic Room 2.x database registration, semantic hooks for SupportSQLite, layout
inflation, and Glide/Coil image loading, and default-on method probes in `extended`, `boundary`, and `all` scopes are
active):

- **Variant selection and debuggable check.** Defaults to the `debug` build type. Every configured name in
  `lionscope { variants }` is validated against actual build types and variants (typos fail configuration), and every
  selected variant is verified at configuration time to be debuggable; selecting a non-debuggable variant (such as
  `release`) always fails the build, even when `-Plionscope.enabled=false` is set.
- **Strict SDK dependency wiring.** Adds `com.github.risyadul.Lionscope:lionscope:<plugin version>` to selected
  debuggable variants and `lionscope-noop:<plugin version>` to all other variants (opt out with
  `addDependencies.set(false)`). The plugin and SDK share one version: if any direct or transitive dependency requests
  another Lionscope SDK version, the build fails naming both versions instead of resolving silently.
- **Missing-repository error.** The plugin adds no repositories (compatible with
  `RepositoriesMode.FAIL_ON_PROJECT_REPOS`). When resolving the variant's classpath fails because `lionscope` is not
  found in any configured repository (not for `clean`, `--offline`, or server/network errors), the build fails with the
  JitPack `maven { ... }` snippet and where to place it.
- **Merged-manifest initializer warning.** For each selected debug variant, `lionscopeCheckManifest<Variant>` inspects
  the merged manifest on every build and prints a build warning naming `Lionscope.install(context)` in
  `Application.onCreate()` if `LionscopeInitializer` or `androidx.startup.InitializationProvider` was removed. It never
  fails the build.
- **Package-to-library table (`lionscopeLibraries<Variant>`).** A cacheable task scans the variant's external runtime
  classpath (`android-classes-jar` artifact view) and generates
  `io.github.risyadul.lionscope.internal.LionscopeLibraries` (for zero-I/O runtime lookup of package prefix → library
  coordinate and version) plus `build/intermediates/lionscope/<variant>/libraries.json` for build-time hook gating and
  reporting. Local project modules and Lionscope's own SDK are excluded from third-party library attribution.
- **Build info (`lionscopeBuildInfo<Variant>`).** A cacheable task reads the variant's merged manifest and generates
  `io.github.risyadul.lionscope.internal.LionscopeBuildInfo` holding the resolved main process name
  (`MAIN_PROCESS_NAME`), application ID, variant name, plugin version, normalized network exclusions
  (`NETWORK_EXCLUDE_PACKAGES`, `NETWORK_EXCLUDE_HOSTS`), active `METHOD_SCOPE`, and configured span thresholds
  (`APP_THRESHOLD_MS`, `DEEP_THRESHOLD_MS`, `SEMANTIC_THRESHOLD_MS`) so the debug SDK recorder and network hooks can
  check process eligibility, exclusions, and build-configured thresholds without a `Context` or I/O.
- **Cache-safe method id → label table (`lionscopeMethodLabels<Variant>`).** A cacheable task scans the variant's
  classes directly (`ScopedArtifact.CLASSES`, `Scope.ALL`) together with `libraries.json` and writes the deterministic
  compact v2 id → label table (`# lionscope-method-labels v2`, with interned library, package, and class tables,
  parameter descriptors omitted unless a method name is overloaded among probed methods in its class, and method rows
  ordered by retention priority: app methods, then precise-probed library methods, then coarse-probed library methods)
  of post-transform methods carrying `Probe.o` / `Probe.co` exit calls to
  `build/outputs/lionscope/<variant>/method-labels.tsv` AND packages it into every instrumented debug APK as the
  generated Android asset `assets/lionscope/method-labels.tsv` (DEFLATE-compressed by AGP inside the APK; never
  packaged into release builds), avoiding visitor side effects so the table stays complete and identical when ASM
  transforms come from Gradle's build cache.
- **Method probe pass (`ProbeClassVisitorFactory`, on by default).** Registered as a separate AGP
  `AsmClassVisitorFactory` pass (`InstrumentationScope.ALL`, `COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS`), independent
  of hooks, active by default for every selected debuggable variant (use `-Plionscope.enabled=false` for an
  uninstrumented one-off debug build):
  - **Scopes & clock/threshold split:**
    - `extended` (default): skips Lionscope's own SDK packages, the base runtime skip list (`java.`, `javax.`,
      `sun.`, `kotlin.`, `kotlinx.coroutines.`, `androidx.compose.runtime.`, `androidx.collection.`), plus
      `androidx.`, `com.google.android.material.`, `com.google.protobuf.`, and `okio.`. App/local classes, `include`
      packages, and boundary methods of non-skipped libraries use the precise `System.nanoTime()` clock (`Probe.i()` /
      `Probe.o(long, int)`, `appThresholdMs` default `2 ms`). All other non-skipped external library methods (and
      `deep` opted-in packages) use the coarse clock (`Probe.ci()` / `Probe.co(long, int)`, `deepThresholdMs` default
      `16 ms`). The skip list always wins (boundary methods included).
    - `boundary`: probes app/local classes and `include` packages in full on the precise clock, and probes only
      boundary override methods (overridable methods declared by `android.*` supertypes from the compile SDK's
      `android.jar`, `androidx.startup.Initializer` including covariant `create(Context)` return types, startup
      `ContentProvider`s, and `Runnable` / `Callable` / `Thread` / `TimerTask`) of non-base-skipped library classes
      on the precise clock.
    - `all`: drops the four extended skips (`androidx.`, `com.google.android.material.`, `com.google.protobuf.`,
      `okio.`) while retaining the base skip list, using the same precise/coarse clock split.
    - `exclude` always skips matching package prefixes (winning over `include` and `deep`); `deep` opts skipped
      packages into full coarse-clock probing (never Lionscope's own SDK).
  - **ASM safety, compatibility, and filter rules:** probe locals are allocated strictly above existing local slots
    without renumbering original slots; non-constructors wrap their body in a catch-all handler appended **after**
    the method's own `catch` / `finally` handlers so existing handlers keep precedence and `Probe.o` / `Probe.co`
    runs once on both normal returns and uncaught exceptions; constructors start timing after `super()` / `this()`
    and record normal exits only (no catch-all handler, and constructors with pre-`super()` branches where
    `AdviceAdapter` loses track or sees multiple `super()` calls stay uninstrumented); explicit monitor methods
    (`MONITORENTER` / `MONITOREXIT`) are skipped while `ACC_SYNCHRONIZED` methods remain probed; optimiser-only
    shapes (stores into an argument or `this` slot — including ordinary parameter reassignments such as
    `s = s.trim()` — or `NEW` without an immediate `DUP` / stored uninitialised in a local) and legacy `JSR` /
    `RET` are skipped; abstract, native, bridge, `@Composable` (descriptor containing `Composer`), trivial
    invoke-free methods (`<= trivialMaxInstructions`, default 12), and methods over 8 000 instructions are skipped.
    When the Sentry Android Gradle plugin (`io.sentry.android.gradle`) is applied in the same project, Lionscope
    automatically skips probing OkHttp's `RealCall.getResponseWithInterceptorChain*` to avoid a local-slot collision
    with Sentry's OkHttp visitor in `lionscope-first` apply order (while keeping `OkHttpInterceptorsHook` and all
    other probes active). Contributors changing method-probe ASM rules, filters, or supported AGP versions should
    also run `./gradlew :lionscope-gradle-plugin:corpusTest` (with JDK 17; see
    [Development](development.md#android-sdk)).
- **Shared hook pass (`HookClassVisitorFactory`), automatic network capture, Navigation auto-tracking, Room
  auto-registration, and semantic hooks.** Provides the hook `AsmClassVisitorFactory` (`InstrumentationScope.ALL`,
  `COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS`) separately from the method-probe pass, always excluding Lionscope's own SDK
  packages (`io.github.risyadul.lionscope` root classes plus `probe`, `hooks`, `internal`, and `gradle`) while still
  allowing sibling packages such as the sample app, together with the reusable exit-hook and call-site ASM helpers.
  Registers:
  - `OkHttpInterceptorsHook` to inject an exit hook on `okhttp3.OkHttpClient.interceptors()` (calling
    `OkHttpHooks.interceptors(Object, List)`, gated by `lionscope.network.okhttp` and a resolved OkHttp 4.x or newer
    library in `libraries.json`, skipping OkHttp 3.x), `OkHttpExclusionHook` to mark `OkHttpClient` instances
    constructed inside `lionscope.network.excludePackages`, and `UrlConnectionHook` to rewrite `URL.openConnection()`,
    `URL.openConnection(Proxy)` and `URL.openStream()` call sites (including `kotlin.io`) to
    `io.github.risyadul.lionscope.hooks.UrlHooks` while respecting `lionscope.network.httpUrlConnection`, the three
    per-method switches, `lionscope.network.excludePackages`, known APM SDK own packages, and a 1-instruction lookahead
    that avoids double-wrapping sites already instrumented by another APM plugin.
  - `NavControllerConstructorHook` to inject a constructor exit hook on `androidx.navigation.NavController` (calling
    `NavHooks.created(Object)`, which defers tracking to the main thread so subclass constructors finish first), gated
    by `lionscope.navigation.autoTrack` and a resolved `androidx.navigation:navigation-runtime` (or KMP `-android` /
    `-jvm`) 2.7+ library in `libraries.json`. Covers `rememberNavController()`, `NavHostController`,
    `NavHostFragment`, custom `NavHostController` subclasses, and nested `NavHost`s, deduplicating with manual
    `Lionscope.trackNavigation(...)` calls; Navigation below 2.7, Navigation 3, and Voyager stay unhooked.
  - `RoomBuildHook` to inject an exit hook on Room 2.x's `androidx.room.RoomDatabase$Builder.build()` (calling
    `RoomHooks.built(Object)`, hooked on Room 2.5–2.8 and runtime-verified on Room 2.7.2), gated by
    `lionscope.storage.autoRegister`. Registers file, in-memory, `setDriver` (`unsupported:driver`), and library
    databases (read-only in v1, carrying `lib` from `LionscopeLibraries` and refusing writes with `read_only:library`),
    keyed by instance as well as name so manual `Lionscope.trackDatabase(name, db)` wins (keeping `lib = null` so
    manual registrations stay writable and never evicted), up to 32 databases app-first with an `untracked` overflow
    count on protocol 16 links (16 on older links). Room 3 (`androidx.room3`) is left unhooked and reported in
    `lionscopeReport<Variant>`.
  - `SqliteHook` (gated by `lionscope.semantic.sqlite`, default `true`) to inject entry-and-exit timing hooks on
    `androidx.sqlite.db.framework.FrameworkSQLiteDatabase` (`query(SupportSQLiteQuery[, CancellationSignal])`,
    `execSQL`, `insert`, plus `compileStatement` return observation) and `FrameworkSQLiteStatement` (`execute`,
    `executeUpdateDelete`, `executeInsert`, `simpleQueryForLong`, `simpleQueryForString`), calling
    `io.github.risyadul.lionscope.hooks.SqliteHooks` to emit `db` semantic spans (never emitting duplicate
    `android.os.Trace` sections). A SQLite lexical scrubber removes `--` line comments and `/* ... */` block comments,
    replaces both single-quoted string literals (`'...'`, including `''` escapes and `X'...'`/`x'...'` hex blobs) and
    double-quoted tokens (`"..."`, including `""` escapes — Android SQLite accepts double-quoted strings as literals,
    whereas Room uses backticks for identifiers) with `?` before truncation to 256 characters (scanning up to 16 KiB and
    never emitting characters from unterminated or scan-truncated literals/comments), keeps `` `backtick` `` and
    `[bracket]` identifiers, numeric literals, table/column names, and SQL keywords intact, and scrubs unquoted URLs,
    `Bearer`/`Basic`/`Token` credentials, and sensitive `key=value` pairs via `HttpRedaction.redactFreeText` (bound `?`
    arguments never reach the span name, and the server hides `db` span names unless the Storage read permission is
    enabled). Caller library attribution is resolved lazily only for spans that pass the 1 ms threshold, and Lionscope's
    own Storage Inspector and Query Console statements are suppressed while still recording the app's own Room first-open
    `onCreate`, migration, and `onOpen` callbacks if the inspector opens an unopened database.
  - `InflateHook` (gated by `lionscope.semantic.inflate`, default `true`) to rewrite `INVOKEVIRTUAL` call sites on
    `LayoutInflater.inflate(...)` (all 4 overloads) and `Activity.setContentView(...)` (all 3 overloads, resolved
    across `Activity` subclasses via AGP `ClassContext`, skipping `INVOKESPECIAL` `super.*` calls and non-`Activity`
    owners such as `Dialog`) to `io.github.risyadul.lionscope.hooks.InflateHooks`, emitting `inflate` semantic spans
    across API 23+ (complementing the API 29+ `LayoutInflater.Factory2` tracker, with caller library attribution
    resolved lazily only after the 1 ms threshold; Compose `ComponentActivity.setContent` calls `setContentView` with a
    `ComposeView` and may emit a `setContentView(ComposeView)` span when it exceeds 1 ms).
  - `ImageHook` (gated by `lionscope.semantic.images`, default `true`) to inject callee hooks on
    `com.bumptech.glide.GlideBuilder.build(...)` (adding a plain `RequestListener` next to the app's own) and
    `com.bumptech.glide.request.SingleRequest` (`experimentalNotifyRequestStarted(Object)` and `cancel()`, supporting
    Glide 4.13+; Glide 4.11 and 4.12 lack `experimentalNotifyRequestStarted` and degrade safely with no crash and no
    spans), `coil.ImageLoader$Builder.build()` (Coil 2.x), and `coil3.ImageLoader$Builder.build()` (Coil 3.x), calling
    `io.github.risyadul.lionscope.hooks.ImageHooks` to pair Glide starts/completions by `(request, target)` identity
    and compose with any Coil `EventListener.Factory`, emitting async `image` semantic spans with redacted source,
    target/resource size, and data source or error status. Glide and Coil remain optional `compileOnly` dependencies in
    the debug SDK and are loaded lazily only when their hooks run.
- **Instrumentation build report (`lionscopeReport<Variant>`).** A cacheable task inspects post-transform classes and
  `libraries.json` and writes `build/reports/lionscope/instrumentation-report-<variant>.txt` and `.json` listing
  injected hook counts, a `[Method probes]` summary (active scope, configured thresholds, probed class count,
  precise/coarse method counts, and top 10 probed packages), missed call sites rewritten by other bytecode plugins
  (such as Firebase Performance, New Relic, Dynatrace, or AppDynamics), and libraries found on the classpath but not
  hooked (such as OkHttp 3.x, Room 3, Navigation below 2.7, Navigation 3, Voyager, Ktor CIO, Cronet, or libraries
  disabled in `lionscope {}`). Console warnings are printed when the task executes; on `UP-TO-DATE` or `FROM-CACHE`
  builds the full findings remain in the `.txt` and `.json` report files.
- **Release safety checks (`lionscopeCheck<Variant>` and `lionscopeCheck<Variant>Bundle`).** For every
  non-instrumented variant, `lionscopeCheck<Variant>` is wired to `assemble<Variant>` (inspecting the packaged APK) and
  `lionscopeCheck<Variant>Bundle` is wired to `bundle<Variant>` (inspecting the packaged AAB directly, including any
  dynamic-feature modules, without forcing APK packaging). Both read the packaged DEX and merged manifest and fail if
  they find any call into `io.github.risyadul.lionscope.probe.*` or `io.github.risyadul.lionscope.hooks.*` from outside
  Lionscope's own SDK packages (`io.github.risyadul.lionscope`, `probe`, `hooks`, `internal`, `gradle`), a debug-only
  class (`LionscopeRuntime`, `LionscopeInitializer`), or a `LionscopeInitializer` manifest entry. `lionscope-noop`
  classes in Lionscope's SDK packages are allowed.

The `lionscope {}` block declares the `network`, `storage`, `navigation`, `semantic`, and `methods` options.
`network.okhttp`, `network.httpUrlConnection`, `network.urlOpenConnection`, `network.urlOpenConnectionProxy`,
`network.urlOpenStream`, `network.excludePackages`, `network.excludeHosts`, `storage.autoRegister`,
`navigation.autoTrack`, `semantic.sqlite`, `semantic.inflate`, `semantic.images`, and default-on `methods`
(`enabled`, `disabledVariants`, `scope` defaulting to `"extended"`, `"boundary"`, `"all"`, `include`, `exclude`,
`deep`, `appThresholdMs`, `deepThresholdMs`, `semanticThresholdMs`, and `trivialMaxInstructions`) take effect now.
`methods.disabledVariants` accepts variant or build-type names selected in `lionscope.variants` to disable method
probes and the packaged `method-labels.tsv` asset for only those variants while keeping hooks, semantic spans, and
method probes on all other selected variants active. Because AGP registers the shared ASM hook transform whenever any
registered hook is enabled in the DSL (even if its target library is absent from the classpath), skipping the ASM
transform passes via DSL requires disabling every active hook (`network.okhttp = false`,
`network.httpUrlConnection = false`, `storage.autoRegister = false`, `navigation.autoTrack = false`,
`semantic.sqlite = false`, `semantic.inflate = false`, and `semantic.images = false`) and `methods.enabled = false`,
or passing `-Plionscope.enabled=false`. Passing `-Plionscope.enabled=false` turns off debug instrumentation (the
shared hook pass, the method-probe pass, `lionscopeLibraries<Variant>`, `lionscopeBuildInfo<Variant>`,
`lionscopeMethodLabels<Variant>`,
`lionscopeReport<Variant>`), the debug merged-manifest initializer warning, and the `lionscopeVerifySdk<Variant>`
repository check (normal Gradle dependency resolution errors still surface) for one build while keeping debuggable
variant validation, SDK dependency wiring, strict version checks, and release safety checks active:

```kotlin
lionscope {
    variants.set(setOf("debug"))
    addDependencies.set(true)
    network {
        okhttp.set(true)
        httpUrlConnection.set(true)
        urlOpenConnection.set(true)
        urlOpenConnectionProxy.set(true)
        urlOpenStream.set(true)
        excludePackages("com.example.analytics")
        excludeHosts("telemetry.example.com")
    }
    storage { autoRegister.set(true) }
    navigation { autoTrack.set(true) }
    semantic {
        sqlite.set(true)
        inflate.set(true)
        images.set(true)
    }
    methods {
        scope("extended") // "extended" (default), "boundary", or "all"
        include.add("com.example.partner")
        exclude.add("com.example.noisy")
        deep.add("androidx.collection")
        appThresholdMs.set(2L)
        deepThresholdMs.set(16L)
        semanticThresholdMs.set(1L)
        trivialMaxInstructions.set(12)
    }
}
```

## SDK recorder (Protocol 16)

> **Unreleased:** The debug SDK includes the in-process timeline recorder, runtime ABI for build-time probes and hooks
> (`io.github.risyadul.lionscope.probe.*` and `io.github.risyadul.lionscope.hooks.*`), and lazy on-device method-label
> resolution from `assets/lionscope/method-labels.tsv`; concrete library hooks and default probe scopes follow in later
> issues.

- **Probe and hook ABI with no-op parity.** `io.github.risyadul.lionscope.probe.Probe` exposes a static,
  allocation-free, lock-free ABI with two clock pairs: `Probe.i()` / `Probe.o(start, id)` on the precise
  `System.nanoTime()` path (default 2 ms span threshold) and `Probe.ci()` / `Probe.co(start, id)` on the coarse-clock
  path (default 16 ms span threshold; the daemon ticker starts lazily on the first `Probe.ci()` while recording is on,
  seeding the coarse clock synchronously from `System.nanoTime()` before returning, and stops when recording turns
  off). Both `i()` and `ci()` return `Probe.OFF` (`Long.MIN_VALUE`) while recording is off so methods entered while
  off and exited after a session starts are discarded instead of counting the off period. The hook ABI classes
  (`OkHttpHooks`, `UrlHooks`, `RoomHooks`, `NavHooks`, `SqliteHooks`, `InflateHooks`, `ImageHooks`) ship
  with matching no-op / pass-through implementations in `lionscope-noop` (verified by `NoopParityTest`).
- **Method table and per-visit aggregates.** A 65 536-slot open-addressing table keyed by the 32-bit method id
  (~1.8 MB, allocated lazily when recording first turns on) tracks global counts, totals, and max durations without
  locks or `Thread.currentThread()` on the fast path. Insertion stops at 75 % load (49 152 slots), counting further
  new methods into `untracked` and marking `methodStats` as `truncated: true`. At each screen-visit boundary the main
  thread publishes only the new visit id (one volatile write); the recorder's background sender thread walks only used
  slots, diffs against the previous snapshot (~1 MB), resets per-slot maxes, resolves the top 200 rows at encode time
  via `AssetMethodLabelResolver` (loading `assets/lionscope/method-labels.tsv` lazily on the background
  `lionscope-recorder` sender thread from the app `Context`, never on the main thread or probe hot path; keeping
  interned package/class/member tables under a 250 000-entry / 32 Mi-char retained budget so a full 250 000-method
  table fits in memory — ~9.5 MiB retained / ~30–60 MiB transient load heap on realistic shared method names, up to
  ~25 MiB retained / ~75–86 MiB transient load heap if all 250 000 member strings are unique, with parse-only maps
  released before final arrays are built — dropping coarse-probed library methods before precise library and app
  methods under either budget if a cap is ever hit, flagging truncation both via `Log.w` and in the session-end
  hot-package report, attributing app methods to the app package and library methods to their Maven coordinate, and
  falling back to `"#<signed-int>"` with `lib: "unknown"` in `methodStats` and `lib` omitted on spans if the asset is
  missing, corrupt, or an id is absent), and sends `methodStats`.
- **Span ring and Trace sections.** Calls at or above their span threshold (configurable in one place; defaults 2 ms
  app/boundary, 16 ms deep, 1 ms semantic) record into an 8 192-entry ring buffer with a `dropped` counter, batched on
  the sender thread into 64 KiB-bounded Protocol 16 `spans` messages with `{monoNs, wallMs}` clock anchors and
  same-thread nested `parent` links. Spans that measure asynchronous or cross-thread work (such as Glide/Coil `image`
  loads and worker-thread `api` HTTP spans, whose `thread` records the initiating thread rather than synchronous
  blocking execution) carry an optional `"async": true` flag on the wire (omitted on synchronous spans; ignored by
  older Protocol 16 servers, while newer servers also treat legacy `kind: "image"` spans without `async` as async) so
  concurrent async wall time is excluded from main-thread `selfMs`, `topLibraries`, and `mainThreadBlocked`, and
  surfaced under `asyncWork` (or `network` for `api`). Blocking HTTP executed directly on the main thread
  (`OkHttp.execute()` or `HttpURLConnection` on `main`) is not marked `async` and continues to count in
  `mainThreadBlocked` and `topLibraries`. Internal semantic spans emit `android.os.Trace` sections on API 29+ while
  `Trace.isEnabled()` is true (sync or async with the span id as cookie, flagged `sectioned: true`) only for kinds the
  platform does not already trace (`api`, `image`, `task`, `compose`, `custom`; never `db` or `inflate`).
- **Compose spans (`Composer.setTracer`).** When Compose runtime 1.2.0+ is present in an eligible instrumented build,
  the SDK installs a `CompositionTracer` (compile-only against `@InternalComposeTracingApi`, detected at runtime,
  chaining to any previously installed tracer when readable and warning once if reflection fails) that records nested
  `compose` spans at or above the 1 ms semantic threshold (allocating span ids lazily so sub-threshold events stay off
  the span-ring lock, attaching the current `visit` on the main thread during an active visit, with library attribution
  via `LionscopeLibraries` and API 29+ `Trace` sections when `Trace.isEnabled()` is true) and tracks per-composable
  invocation counts and durations (including sub-threshold calls, up to 4 096 distinct composables) merged into
  per-visit `methodStats` without inflating method-probe `calls` or `untracked`. Requires Compose compiler trace
  markers (`includeTraceMarkers`, on by default) and can conflict with `androidx.compose.runtime:runtime-tracing` if
  installed after Lionscope; see [Known limitations](limitations.md).
- **Eligibility without `Context` and startup buffer.** Lazy bootstrap on the first probe call (or
  `LionscopeInitializer` when it runs first) touches no `Context` and performs no disk I/O: it reads
  `LionscopeBuildInfo.MAIN_PROCESS_NAME` once by class name, compares it with
  `Application.getProcessName()` on API 28+ (skipping secondary processes without allocating buffers), and buffers
  provisionally on API 23–27 until `LionscopeInitializer` confirms the main process or the 30 s startup window ends
  (secondary processes drop their buffer and turn off). Startup spans (`startup: true`), screen visits, and per-visit
  `methodStats` stay bounded in memory for up to 30 s and are flushed only into a verified Protocol 16 profiling
  session (never an unproven link, `inspect`-only link, or server below protocol 16); they are dropped if the window
  expires without one.
- **Calibration, hot-package report, visit ids, and monotonic screen events.** At session start the sender thread
  runs a short warm-JIT probe loop on an isolated scratch table to report `probeNsPerCall` alongside `calls` as a
  warm-JIT `"at least"` overhead lower bound. Throughout the session, the sender thread also accumulates bounded
  per-package call counts (never on the probe hot path or main thread) and, when the profiling session stops, logs a
  bounded **Hot-package report** via `Log.i` under tag `Lionscope` (visible in Lionscope's Logcat panel,
  `search_logcat` with tag `Lionscope`, and `adb logcat -s Lionscope`) listing the top 10 packages by call count,
  the warm-JIT `"at least"` overhead lower bound, and up to 5 suggested `lionscope { methods { exclude.add("...") } }`
  entries for noisy third-party packages (alongside the build-time `[Method probes]` summary in
  `build/reports/lionscope/instrumentation-report-<variant>.txt`). `ScreenTracker` assigns monotonically increasing
  `visit` ids and `System.nanoTime()` timestamps (`monoNs`) on every screen transition (gated to Protocol 16 links
  on the wire).

## Keeping it out of release builds

`debugImplementation` means release builds contain nothing from Lionscope: no classes, no
`InitializationProvider` entry, no `INTERNET` permission added by the SDK. As a second guard, the SDK does
nothing unless the app is debuggable (`FLAG_DEBUGGABLE`).

Apps that call the API explicitly (`Lionscope.install()`, `Lionscope.isActive()`, `Lionscope.trackNavigation()`,
`Lionscope.okHttpInterceptor()`, `Lionscope.trackDatabase()`, `Lionscope.reportFullyDrawn()`,
`Lionscope.markStartupMilestone()`) also need it to compile in release; for them there
is a no-op artifact with the same API (its interceptor only passes requests on):

```groovy
releaseImplementation "com.github.risyadul.Lionscope:lionscope-noop:0.14.0"
```

## Cost when no dashboard is connected

- Lifecycle callbacks only record the current top screen; nothing is sent while there is no connection.
- In an app with Compose UI, Compose's tooling data is on from the start (so that the Inspector can read it later):
  composition is a little slower and keeps a little more in memory, as under Android Studio's inspector. Opt out
  with the `io.github.risyadul.lionscope.composeInspection` meta-data (the Inspector then uses uiautomator there).
- `FrameMetrics` listeners are registered only while the dashboard has accepted the app (an active session for
  that package), so there is no per-frame work otherwise.
- The SDK tries to reach `127.0.0.1:8700` every 1 → 2 → 5 s while the app is in the foreground (a refused
  local connection when nothing listens), slows to every 15 s after 10 minutes of foreground time without a
  dashboard, and stops trying 30 s after the app goes to the background until it comes back.
- The main-thread watchdog thread exists only while a dashboard has accepted the app at protocol v2 and an
  activity is started; StrictMode is off until you enable it, and its reporter thread stays idle (no work)
  after the first enable.
- `Lionscope.okHttpInterceptor()` outside a profiling session is one volatile read and `chain.proceed`.
- Saved-state measurement runs only during a profiling session with a 0.12.0+ server (see
  [Saved state](features/saved-state.md)); otherwise a lifecycle callback returns at once.
- The RxJava hooks are installed only during a profiling session (see [RxJava tracking](features/stalls.md));
  a process that never had one has none. The Looper's message logging is not used (a `Printer` would cost about
  3 µs per main-thread message and 17 µs per coroutine dispatch).
- The timeline recorder stays off (one volatile check per probe exit, zero buffers allocated until first turned on,
  and no coarse-clock thread until a coarse probe runs while recording is on) outside the 30 s startup window of
  instrumented builds and active verified Protocol 16 profiling sessions.
- Its threads run at background priority (except the frame-metrics, watchdog, and active coarse-clock threads, which
  must not be starved while the app is busy); a bounded outbound queue drops the oldest messages instead of growing;
  SDK errors are contained and never reach the app's crash handler.
