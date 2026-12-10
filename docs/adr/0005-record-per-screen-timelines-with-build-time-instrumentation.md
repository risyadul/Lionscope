---
status: accepted
---

# Record per-screen timelines with build-time instrumentation

Accepted 2026-12-05 (drafted 2026-12-04; revised 2026-12-05 with the owner's decisions). Implemented on `main`
through PRs 1–20, P1, and P2; the coordinated release (`#91`, PR 21) is held until Reports (`#147`,
[ADR 0006](0006-reports-performance-dashboard.md)) ships. Two spikes ran outside the repository on emulators:
an instrumentation spike (Gradle plugin, SDK recorder, overhead) and a server spike (Perfetto, protocol,
stores, MCP), with a Perfetto follow-up on API 29 and 30 emulators. Two further analyses informed this
revision: a runtime JVMTI agent spike and an independent second opinion on plugin against agent. This decision
extends [ADR 0002](0002-organize-navigation-by-debugging-workflow.md) (where the new views live) and
[ADR 0004](0004-enable-permissions-by-default-with-live-settings.md) (network bodies and permissions). One
question remains open: Perfetto CPU sampling with `traced_perf` (see [Open questions](#open-questions)).

Terms used throughout: a **screen visit** is one stay on a screen, from enter to exit. A **span** is one timed
piece of work with a start and a duration. A **summary** is the per-visit findings list; the **timeline** is
the visit's spans drawn over time. A **capture window** is a period during which the server records a Perfetto
trace. A **hook** is a call the plugin injects at one known place (a library method or a call site); a
**probe** is the timing pair it injects into every method of a scope. **Boundary tracing** probes only methods
where a library takes control from the platform (defined below). A **third-party SDK** is any library the app
ships but did not write: analytics, crash reporting, ads, attribution, messaging, payments, session replay.

## Problem

Lionscope shows a screen's frames, stalls, layout inflation and, with a manually added interceptor, its OkHttp
requests. It cannot answer "what ran while this screen was active, and which library did it": API calls made
by clients the app does not own, Room/SQLite queries, lifecycle callbacks, image loading, Compose, and work
done by third-party SDKs. Several features also depend on setup code that apps forget or cannot write:

- Network capture needs `Lionscope.okHttpInterceptor()` in every `OkHttpClient`. That misses clients built
  inside libraries and every `HttpURLConnection` caller (Glide's default fetcher, Volley, many SDKs).
- Storage needs `Lionscope.trackDatabase(name, db)` once per Room database. An app with two databases needs it
  twice, and databases that libraries create (WorkManager) cannot be registered at all.
- Navigation Compose screens need `Lionscope.trackNavigation(navController)` for each controller.

The owner wants a per-screen summary first and a timeline as the drill-down, with work attributed per library,
and wants the setup that today needs code to happen on its own.

## Decision

Decided by the owner on 2026-12-05.

1. **Plugin-first.** Ship a Lionscope Gradle plugin, `io.github.risyadul.lionscope`, that instruments bytecode
   at build time with the AGP Instrumentation API (`AsmClassVisitorFactory`, `InstrumentationScope.ALL`) in
   debuggable app variants only, plus a recorder in the debug SDK. A runtime JVMTI agent is a later add-on,
   mainly for profiling debuggable builds without a rebuild (QA builds); it is not part of v1 (see [Options
   considered](#options-considered) and [Future work](#future-work)).
2. **The plugin is Lionscope's automatic setup.** Every feature that needs code in the app today gets it from
   the plugin where that is safe (see [Automatic setup](#automatic-setup)): the OkHttp interceptor,
   `HttpURLConnection` capture, Room database registration, Navigation tracking and the SDK dependencies. The
   manual APIs stay for apps without the plugin and keep working next to it.
3. **What it injects.**
   1. **Network hooks:** an exit hook on `okhttp3.OkHttpClient.interceptors()` that returns the list with the
      Lionscope interceptor last, and call-site hooks on `URL.openConnection()`, `openConnection(Proxy)` (which
      call the original method and wrap the returned connection) and `openStream()` (which calls
      `openConnection()`, wraps the connection and returns `wrapper.getInputStream()`; see
      [Network auto-capture](#network-auto-capture)).
   2. **Setup hooks:** an exit hook on `RoomDatabase.Builder.build()` that registers the database, and one on
      the `NavController` constructor that tracks it.
   3. **Semantic hooks** at known boundaries: SupportSQLite statement execution, `LayoutInflater.inflate` and
      `setContentView`, third-party ContentProviders and `androidx.startup` initializers, and Glide/Coil
      request listeners. Lifecycle work comes from the probes on platform callbacks; Compose comes from the
      composition tracer.
   4. **Method probes** with a skip list, a trivial-method filter and a duration threshold. Every probed call
      adds to per-method aggregates; calls at or above the threshold also become spans.
4. **Default method-probe scope in debug builds: `extended`.** Every scope skips Lionscope's own packages and
   the hot language runtime: `java.`, `javax.`, `sun.`, `kotlin.`, `kotlinx.coroutines.`,
   `androidx.compose.runtime.` and `androidx.collection.` (the spike's base list). `extended` also skips every
   class in `androidx.`, `com.google.android.material.` (added in `#84` after the `:sample` hot-package report
   showed Material Components accounting for 39 526 / 99.7 % of probed calls), `com.google.protobuf.` and `okio.`,
   and probes all other library code, third-party
   SDKs included. The skip list always wins: a class in a skipped package is never probed, boundary methods
   included. **Boundary tracing** (`boundary`) is the lighter mode, `all` drops the four extended skips, and
   the `deep` option includes a named skipped package in full (never Lionscope's own). **Clock and threshold split
   (settled in `#84`):** app and local classes, `include` packages, and boundary methods of non-skipped library
   classes use `System.nanoTime()` (`Probe.i()` / `Probe.o(long, int)`) with the 2 ms (`appThresholdMs`) threshold;
   non-boundary external library methods in `extended` and `all` — as well as `deep` opted-in packages — use the
   coarse clock (`Probe.ci()` / `Probe.co(long, int)`) with the 16 ms (`deepThresholdMs`) threshold; the skip list
   still always wins, boundary methods included. In the spike's extended build, one List screen made about 27 254
   probed calls (15 379 on Compose), and on the physical Xiaomi 12T `pairNanoTime` cost 382.5 ns/op against
   39.0 ns/op for `pairCoarse` (9.8×): keeping non-boundary library methods on the coarse clock avoids adding
   ~10 ms/screen of `nanoTime()` probe overhead while preserving exact timing on low-volume app and boundary
   methods. The extended build the
   spike measured skipped 9 named `androidx` packages plus `com.google.protobuf` and `okio` (11 entries in
   all), and still traced the other `androidx` packages, so the shipped list probes a subset of what was
   measured; the overhead gate (see [Risks](#risks)) runs on the shipped list before PR 16, the method-scope
   PR, merges. The data behind this
   choice is under [Evidence](#evidence): the agreed all-dependencies list added 14 % to Compose time to ready
   on API 36 (p 0.0002) and 7.1 % to Compose cold start on API 28 (p 0.004); the extended list and boundary
   tracing showed no change that survives the correction for eight comparisons on either API level (the
   closest, extended on API 28 Compose cold start, was +3.4 % with an interval of +0.2 to +5.7 and p 0.056),
   the data does not separate them, and only the extended list records third-party SDK internals (about 11 100
   calls into the spike's SDK on one screen, against 23 with boundary tracing).
5. **Distribution.** The Gradle plugin is published to the Gradle Plugin Portal, so apps apply it with a plain
   `plugins { id("io.github.risyadul.lionscope") version "…" }`. The SDK stays on JitPack.
6. **Perfetto** is supported on API 31+ with manual capture windows that the dashboard or an agent starts and
   stops, with a duration cap. API 29–30 is supported too, with jank counted from the SDK's FrameMetrics
   instead of Perfetto, because FrameTimeline does not exist there. API 28 and below get the SDK-only
   timeline. The summary never depends on Perfetto: SDK spans, aggregates and screen visits produce it on API
   23+.

Every injected hook body catches and contains its own failures (logging once, never rethrowing anything but
`VirtualMachineError`), so profiling cannot crash the host app.

### Decisions confirmed 2026-12-05

Items 1–3 were confirmed by the owner on 2026-12-05. The others follow the design review's recommendations and
are decided.

1. Perfetto P1 and P2 ship in the same release as the rest; moving them to a later release needs the owner's
   OK.
2. Room 3 (`androidx.room3`) is out of v1 and follows as its own change.
3. Library databases are read-only in v1: listed with status `ok` and their library, writes refused with
   `read_only:library`.
4. Startup buffers: a 30 s window, at most 256 exchanges and 2 MiB of network data (text bodies up to 64 KiB
   each), the 8 192-entry span ring and the fixed aggregate table, sent only into a verified profiling
   session.
5. Startup request bodies are held in app memory before any session exists and follow ADR 0004's Network
   bodies permission when they arrive.
6. A removed initializer entry gives a build warning that names `Lionscope.install(context)`; it never fails
   the build.
7. When another bytecode plugin conflicts with a hook, Lionscope turns its own hook off for that build and
   reports it; it never fails the build for it.
8. Span thresholds: 2 ms for app and boundary methods, 16 ms for deep scopes, 1 ms for semantic spans,
   revisited with physical-device data before PR 16 merges.
9. Deep scopes switch to `nanoTime()` if the coarse clock's p99 lag on a reference physical device exceeds 10
   ms.
10. The plugin and the SDK are released with one version, and a mismatch fails the build.
11. The `extended` scope is exactly the list in Decision 4.
12. The overhead gate in [Risks](#risks): 80 interleaved cold starts per screen and build on the API 36
    reference emulator comparing the candidate probe scope against the full debug SDK (`:lionscope`, hooks and
    semantic spans active) with only the method-probe pass disabled for the plain baseline via
    `lionscope { methods { disabledVariants.add("overheadPlain") } }` (so `overheadPlain` stays probe-free even
    without a CLI flag, and `scripts/overhead/run.mjs` enforces an APK probe guard before measuring), not
    `:lionscope-noop`, so the gate isolates probe cost; a median change under +5 % and a 95 % upper bound under
    +10 %. SDK startup cost (`:lionscope-noop` against the full SDK with probes off) is measured with the
    report-only `scripts/overhead/run.mjs --info-noop` command, reported separately in the verification record
    as information, and never gated.
13. Storage lists up to 32 databases on protocol 16 links, with a count of the rest, and 16 on older links.
14. The spike evidence moves to `docs/verification/`; the PR plan stays in this ADR.

### Automatic setup

What the plugin automates, for each setup step the SDK and docs ask for today:

| Manual step today                                                                       | Automated by the plugin | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | v1           |
| --------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| `Lionscope.okHttpInterceptor()` in each `OkHttpClient` (Retrofit, Ktor's OkHttp engine) | Yes                     | Exit hook on `OkHttpClient.interceptors()`; clients the app built with the manual interceptor are left as they are                                                                                                                                                                                                                                                                                                                                                       | Yes          |
| Nothing possible today for `HttpURLConnection`                                          | Yes                     | Call-site hooks on `URL.openConnection()`, `openConnection(Proxy)` and `openStream()`, each with its own switch                                                                                                                                                                                                                                                                                                                                                          | Yes          |
| `Lionscope.trackDatabase(name, db)` per Room database                                   | Yes                     | Exit hook on Room 2.x's `RoomDatabase.Builder.build()`; library databases labelled with their library and read-only. Room 3 (`androidx.room3`) is not hooked in v1                                                                                                                                                                                                                                                                                                       | Yes          |
| `Lionscope.trackNavigation(navController)` per controller                               | Yes                     | Exit hook on the `androidx.navigation.NavController` constructors (covers `NavHostController`, `rememberNavController` and `NavHostFragment`)                                                                                                                                                                                                                                                                                                                            | Yes          |
| `debugImplementation` of `lionscope` and `releaseImplementation` of `lionscope-noop`    | Yes                     | The plugin adds both with the plugin's version; opt-out flag. The JitPack repository stays in the app's build, and a missing one fails configuration with the line to add                                                                                                                                                                                                                                                                                                | Yes          |
| `Lionscope.install(context)` in apps that remove `InitializationProvider`               | Partly                  | v1 reads the merged manifest and prints a build warning naming the fix (`Lionscope.install(context)` in `Application.onCreate`) when Lionscope's initializer entry is removed; it never fails the build, because apps that remove `InitializationProvider` on purpose call `install` themselves. Injecting `install` into the app's `Application.attachBaseContext` is possible but runs before the app's own setup in an order the app chose, so it waits for a request | Warning only |
| `Lionscope.reportFullyDrawn()`                                                          | No                      | Only the app knows when it is ready. `Activity.reportFullyDrawn()` and `FullyDrawnReporter` are already observed without code                                                                                                                                                                                                                                                                                                                                            | –            |
| `Lionscope.markStartupMilestone(name)`                                                  | No                      | The names are the app's; method probes and startup-provider spans already show what ran during startup                                                                                                                                                                                                                                                                                                                                                                   | –            |
| `Lionscope.isActive()`                                                                  | –                       | A query, not setup                                                                                                                                                                                                                                                                                                                                                                                                                                                       | –            |
| `getScreen()` screen aliases, `composeInspection` meta-data                             | –                       | Conventions and opt-outs, not setup; a `lionscope {}` option for the meta-data can come later                                                                                                                                                                                                                                                                                                                                                                            | –            |

### Options considered

| Option                                                                              | Verdict                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build-time bytecode (AGP Instrumentation API)                                       | **Chosen.** Works on every API level the SDK supports (23+), on every launch however it starts, with no adb step. It reaches third-party and obfuscated code, and D8 re-allocates registers and validates the injected code, so most mistakes fail the build instead of the app. Pure JVM code, tested with Gradle TestKit. Costs: a plugin line and a rebuild, dex growth and some injected-code cost in every instrumented debug launch (dex +4.4 % with the extended list, no time cost that survives the correction for multiple comparisons), a release guard, and a plugin to publish.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Runtime JVMTI agent (ART TI over adb)                                               | **Later add-on, not v1.** A native agent attached over adb (`cmd activity attach-agent` on 8.0+, `am start --attach-agent` before bind on 8.1+, `code_cache/startup_agents` on every launch on 11+) needs no app code and no rebuild, works on any debuggable APK including QA builds, costs nothing outside sessions, and is release safe by construction (ART and ActivityManager refuse non-debuggable apps). It rewrites dex at runtime (slicer, as Android Studio's App Inspection does) and can hook getters and boot classes, so one exit hook on `java.net.URL.openConnection()` covers every caller, as Studio's Network Inspector does. Costs: nothing on API 23–25 and practically 28+ (8.0 lacks method entry/exit; load-time rewriting cost 5.4 ms per class on API 28); a bad load-time rewrite is a `VerifyError` crash (the agent spike hit 3 verifier failures in about 2 400 classes); late attach misses startup unless Lionscope launches the app; it needs `run-as`, which some OEM builds break; and it brings C++ upkeep: a `.so` per ABI, slicer, NDK in CI, 16 KB pages and ART behaviour per release. JVMTI method entry/exit events deoptimise the whole runtime on API 28–33 and are not an option. |
| Sampling (simpleperf, Perfetto `traced_perf`, an SDK stack sampler)                 | **Complementary.** It needs no build change, sees native and background work, and gives self time, but it is statistical and cannot give exact request or query spans or per-screen counts. The existing stall watchdog already samples the main thread. Perfetto CPU sampling is recorded as an option under the open questions.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Manual APIs only (`Lionscope.okHttpInterceptor()`, `trackDatabase`, trace sections) | Kept as the baseline that works without the plugin. It cannot reach code the app does not own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Whole-program `ScopedArtifacts` transform                                           | Rejected: a `ScopedArtifacts.Scope.ALL` task could assign dense global method ids, but it is not incremental and runs after all compilation. The legacy Transform API was removed in AGP 8.0.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Host-side dex rewriting of the APK                                                  | Rejected: re-signing breaks sign-in, Play Integrity and signature permissions, and reinstalling wipes app data.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Plugin-first was chosen because Lionscope's SDK supports API 23+, startup must be visible on every launch (an
icon tap, a deep link or Android Studio's Run, not only launches Lionscope starts), failures should show at
build time, and the project has no native toolchain to maintain. The agent's real advantages (no rebuild, any
debuggable APK, no cost outside sessions) are why it stays on the roadmap. To keep that door open, hook bodies
are plain Java in the SDK (`io.github.risyadul.lionscope.hooks`) and know nothing about how they were
injected, so a later agent can call the same bodies.

## Architecture

### Gradle plugin (`io.github.risyadul.lionscope`)

- New JVM module `android-sdk/lionscope-gradle-plugin` (`java-gradle-plugin`), compiled against
  `com.android.tools.build:gradle-api` of the oldest supported AGP and using AGP's ASM at runtime. Write it in
  Java, or in Kotlin with `apiVersion`/`languageVersion` pinned to the Kotlin embedded in the oldest supported
  Gradle. **Minimum AGP 8.0**, verified by a CI matrix of 8.0, the repository's 8.9.1 and the latest 9.x (the
  API used exists from 7.2; the spike proved 8.9.1 and 9.5.3).
- Published to the Gradle Plugin Portal with its marker artifact. JitPack builds `com.github.<user>.<repo>`
  coordinates, so a plugin marker for `io.github.risyadul.lionscope` would not resolve there and every app
  would need a `pluginManagement` repository and a `resolutionStrategy` mapping. `docs/releasing.md` gains the
  Portal step; the plugin and SDK versions are released together.
- Applies to `com.android.application` only. Library modules may instrument only their own classes; the app
  that consumes them instruments their classes with `InstrumentationScope.ALL`.
- Uses `androidComponents.onVariants(selector().withBuildType(...))` for the configured build types (default
  `debug`), `variant.instrumentation.transformClassesWith(..., InstrumentationScope.ALL)` and
  `setAsmFramesComputationMode(COMPUTE_FRAMES_FOR_INSTRUMENTED_METHODS)` (the `Component.instrumentation` API
  of AGP 7.2+; the older `Component.transformClassesWith` was removed in AGP 9.0).
- Validates at configuration time that every selected variant is debuggable and fails the build otherwise. A
  build type chosen by name is not proof: the spike's `plain` type was debuggable yet uninstrumented, and the
  reverse mistake would ship probes.
- **Dependencies.** Adds `com.github.risyadul.Lionscope:lionscope:<plugin version>` to instrumented build
  types and `lionscope-noop` to the others, with an opt-out flag. The version is strict because injected calls
  target an internal ABI (`io.github.risyadul.lionscope.probe.*`, `…hooks.*`) that only the same SDK version
  provides. When a library module or the version catalog brings another SDK version, the build fails with a
  message naming both versions instead of resolving silently.
- **Repository.** The plugin adds no repository. The SDK stays on JitPack, and settings that use
  `RepositoriesMode.FAIL_ON_PROJECT_REPOS` forbid a plugin from adding one. When the `lionscope` artifact does
  not resolve, the plugin fails configuration with a message that gives the JitPack line from the README
  (`maven { url = uri("https://jitpack.io"); content { includeGroup("com.github.risyadul.Lionscope") } }`) and
  says where it goes (`dependencyResolutionManagement` in settings, or the module's repositories).
- A `lionscopeLibraries<Variant>` task reads the variant's runtime classpath (artifact view) and writes a
  table of package prefix → library coordinate and version into a generated class. `ClassContext` does not say
  which artifact a class came from, so the class visitor cannot attribute libraries by itself. The same table
  labels requests, spans and databases with their library, and decides hooks that depend on a library version
  (OkHttp below 4 gets no hook) at build time rather than with a runtime class check.
- A `lionscopeCheck<Variant>` task, wired to both `assemble<Variant>` and `bundle<Variant>` of every
  non-instrumented variant, reads the packaged dex and the merged manifest and fails when it finds any of: a
  call into `io.github.risyadul.lionscope.probe.*` or `io.github.risyadul.lionscope.hooks.*` from a class
  outside Lionscope's own packages (an injected probe or hook); a debug-only class (`LionscopeRuntime`,
  `LionscopeInitializer`); or the `LionscopeInitializer` entry in the merged manifest. It does not reject the
  package as a whole: `lionscope-noop` lives in `io.github.risyadul.lionscope` and ships the probe and hook
  stubs, and release builds use it. The spike's check looked only for its own probe package, and its release
  APK contained none.
- **Configuration.** A `lionscope {}` block with `variants`, `network` (`okhttp`, `httpUrlConnection`,
  `exclude` packages and hosts), `storage` (`autoRegister`), `navigation` (`autoTrack`), `semantic`, and
  `methods` (`scope` of `extended`, `boundary` or `all`; `include`, `exclude`, `deep`, thresholds,
  `trivialMaxInstructions`), plus a Gradle property that turns the plugin off for one build. All of these are
  `@Input`s of the instrumentation parameters, so a change reruns the transform and nothing else.
- **Always on in debug builds.** The plugin instruments every selected variant with the default scope; the
  recorder stays off until a session or the startup window, but the injected code is present either way
  (switching the recorder off did not remove the measured cost). Deep scopes are opt-in. The one-build off
  switch is for apps that want an uninstrumented debug build.

### Instrumentation rules (from the spike)

- **Hooks and probes are separate passes.** The skip list and scope apply to method probes only. A hook
  applies to its target class or call site in every class except Lionscope's own, whatever the scope says: the
  OkHttp hook works although `okhttp3` is traced, and the Room hook works although `androidx.*` is skipped.
- **Callee hooks first.** A hook in one library class (`OkHttpClient`, `RoomDatabase.Builder`,
  `NavController`, `FrameworkSQLiteStatement`) touches one class and fails in one place. A call-site hook on a
  platform API (`URL.openConnection()`, `LayoutInflater.inflate`) has to visit every class, which costs build
  time and collides with other plugins that rewrite the same calls, so the plugin uses call sites only where
  the target is a platform class it cannot change, and gives each one its own switch.
- **Probe shape.** `long t = Probe.i()` at method entry and `Probe.o(t, id)` before each return. Methods other
  than constructors, and without explicit monitors, also get a catch-all handler that records the exit and
  rethrows. The catch-all entry is appended **after** the method's own handlers so they keep precedence.
- **Constructors.** The probe starts after the `super()` or `this()` call (ASM `AdviceAdapter`) and records
  normal exits only. R8-optimised library code can place pre-`super()` blocks after the `super()` call (seen
  in `play-services-basement` `Logger.<init>`). A contiguous catch-all range then covers code where `this` is
  still uninitialised, and D8 crashes. `AdviceAdapter` also loses track in some constructors with branches
  before `super()`; those stay uninstrumented.
- **Explicit monitors.** Skip methods that contain `MONITORENTER`. R8 keeps the `return` inside the compiler's
  monitor-exit handler range, so any call injected there makes ART report "failed lock verification and will
  run slower" and interpret the method. The spike hit this in 3 methods of its third-party SDK and saw 0 after
  adding the rule. Synchronized methods (`ACC_SYNCHRONIZED`) are safe and stay probed.
- **Optimiser-only shapes.** Skip methods that reuse an argument slot (or `this`) for another value, or store
  an uninitialised `new` in a local. Even with frames recomputed for instrumented methods or classes, D8
  reported "Invalid stack map table" for such methods (the spike's third-party SDK and Play services) on AGP
  8.9.1 and 9.5.3; the rule removed every warning. The warning counts were read from build output and not
  saved.
- **Also skipped:** abstract, native and bridge methods; trivial methods (no invoke and at most 12
  instructions); methods over 8 000 instructions (64 KiB method limit); `@Composable` functions (descriptor
  has `Composer`), which the composition tracer covers; and Lionscope's own packages, so the recorder never
  re-enters itself.
- **Boundary tracing.** In a library class, probe a non-static, non-private method only when its name and
  descriptor match an overridable method declared by one of the class's supertypes in `android.*` (read from
  the compile SDK's `android.jar`), by `androidx.startup.Initializer`, or by `Runnable`, `Callable`, `Thread`
  or `TimerTask`. That covers third-party `ActivityLifecycleCallbacks`, `ContentProvider.onCreate`, startup
  initializers, `Handler.handleMessage` overrides and named tasks without wrapping anything. App packages are
  always fully probed. Boundary methods are probed only in classes outside the skip list, as in the spike. The
  spike's boundary set was the `android.*` supertypes and the four JDK types; `androidx.startup.Initializer`
  is added in v1 without having been measured (the overhead harness reports the boundary scope's cost with it,
  but only the default scope is gated). The prototype's rule is broad (it also probes overrides such as
  `View.setClipToPadding`), and it misses library work that runs in lambdas, coroutines or classes with no
  platform supertype; v1 attributes that work only by time window (see [Cross-thread
  attribution](#cross-thread-and-coroutine-attribution)).
- **Kotlin.** A `suspend` function gets one probe pair per resumption, so its spans are segments, not the
  logical duration (in round 1, one logical call to `suspending()` entered it 3 times). Inline functions are
  copied into callers and count toward the caller. Lambdas compiled to `invokedynamic` become D8 synthetic
  classes after instrumentation; their bodies are ordinary methods (`lambda$…` from javac, `<fn>$lambda$N`
  from Kotlin 2.x) and are probed when their class is.
- **D8 desugaring** runs after instrumentation, so injected code is plain Java 8 bytecode, and the recorder
  may only use APIs available on API 23.
- **Method ids.** The factory runs per class and in parallel, so dense global ids are impossible. The id is
  the 32-bit hash of `owner.name+descriptor`, and the recorder keys an open-addressing table by the full id.
  With 118 765 instrumented methods (agreed skip list), about 1.6 colliding pairs are expected; a collision
  merges two methods' statistics. Labels never travel with the call: the plugin writes an id → label table at
  build time, and the SDK resolves labels from the plugin-generated table on its sender thread at encode time,
  never on the probe hot path (falling back to `"#<signed-int>"`, matching the id field of `M` rows in `method-labels.tsv`,
  with `lib: "unknown"` in `methodStats` and `lib` omitted on spans when no resolver is registered).

### SDK recorder

- `io.github.risyadul.lionscope.probe.Probe` is static and allocation-free on the fast path, with two clock
  pairs: `Probe.i()` / `Probe.o(start, id)` on the `nanoTime()` path (app and boundary methods) and
  `Probe.ci()` / `Probe.co(start, id)` on the coarse-clock path (deep scopes; see Clock). While the recorder is
  off, both `Probe.i()` and `Probe.ci()` return `Probe.OFF` (`Long.MIN_VALUE`) without reading `nanoTime()` or
  starting the ticker; if a method enters while the recorder is off and exits after recording starts, `Probe.o()`
  and `Probe.co()` see `Probe.OFF` and discard the measurement so off-period time is never counted as method
  duration. Otherwise `Probe.o()` / `Probe.co()` reads the clock, looks up the method's slot and updates global
  count, total and max without locks and **without thread identity**. Concurrent increments from background
  threads can be lost, so background counts are lower bounds. Only a call at or above the threshold (a span)
  reads `Thread.currentThread()` (and `Process.myTid()` for its `thread` field), under a lock, into a ring
  buffer with a `dropped` counter.
- **Method table.** An open-addressing table keyed by the full 32-bit id, with 65 536 slots (keys plus count,
  total and max, about 1.8 MB, allocated when the recorder first turns on). Lookups read the key array without
  locks. A miss takes a lock, probes again and inserts, once per method per process, as the spike did; a
  thread that raced past the new key takes the same lock and finds it, so a method never gets two slots. Each
  insert also appends the slot to a used-slots list. At 75 % load the table stops inserting: further new
  methods count only into an `untracked` total, and `methodStats` reports `truncated: true`.
- **Per-visit aggregates.** The probes never reset the table. At each screen-visit boundary the main thread
  only publishes the new visit id (one volatile write). The recorder's sender thread then walks the used-slots
  list, subtracts the previous snapshot's count and total from the current values, and sends the top 200 rows
  by total as that visit's `methodStats`. It reads each slot's max and resets it to 0, so a concurrent exit
  can be lost and max is a lower bound. Calls that finish between the boundary and the snapshot (a few ms)
  count toward the previous visit. The walk costs time proportional to the used slots, off the main thread,
  and the two snapshot arrays add about 1 MB.
- **Per-thread aggregates and self time are not on the fast path in v1.** Their cost depends on the device. On
  the API 36 emulator a main-thread split cost 55.9 ns per probe pair against 4.6 ns, and a shadow stack for
  self time 110 ns, because `Thread.currentThread()` took 54 ns there. On the API 28 emulator the same split
  cost 3.1 ns and the shadow stack 3.8 ns (the thread read took under 1 ns). Physical devices were not
  measured, so v1 leaves both out: main-thread time and self time come from spans, the server derives self
  time from nested spans, and calls below the threshold count toward their parent span's self time. `selfNs`
  in `methodStats` is dropped from v1. The recorder PR (PR 8) measured the thread read on a physical Xiaomi 12T
  (Android 15, API 35, `arm64-v8a`) at 108.2 ns/op median (105.9–108.9 ns across 5 rounds — 2.8× the coarse
  probe pair's 39.0 ns/op), supporting leaving `Thread.currentThread()` off the v1 fast path
  (see [SDK recorder physical-device run, 5 December 2026](../verification/sdk-recorder-device-run-2026-12-05.md));
  a later version can add the shadow stack only where it is cheap.
- **Clock.** Semantic spans use `System.nanoTime()` (CLOCK_MONOTONIC), as the server's clock mapping requires.
  So do probes in app packages and boundary methods: they are few (under 3 000 calls per screen in the
  boundary build), and `nanoTime()` cost 26 ns on the API 36 emulator and 130 ns on API 28. Probes in the deep
  scopes (all other third-party methods) read a coarse clock instead: a field that a daemon ticker thread sets
  from `nanoTime()` and then sleeps 1 ms. Its error depends on the device. On the API 36 emulator the ticker
  reached 214 ticks per second and lagged `nanoTime()` by 0.9 ms at the median, 2.9 ms at p99 and 6.6 ms at
  worst while idle (0.5, 1.1 and 4.1 ms with all cores busy). On the API 28 emulator it reached 171 ticks per
  second and lagged by 3.7 ms at the median, 9.3 ms at p99 and 9.6 ms at worst while idle (0.5, 1.1 and 10.3
  ms busy): an idle CPU oversleeps. A deep-scope span is therefore accurate to about 10 ms and never lands
  exactly on Perfetto rows the way semantic spans do. The ticker starts lazily on the first `Probe.ci()` while
  the recorder is on, seeding the coarse field synchronously from `nanoTime()` before returning so a fresh or
  restarted ticker never yields a zero or stale start timestamp. When the recorder turns off, the ticker stops
  and the coarse field resets to `Probe.OFF` (`Long.MIN_VALUE`), so a method entered while off is discarded on
  exit rather than absorbing the off period. While active, the ticker costs 0.65 % (API 36) to 1.2 % (API 28)
  of one core in the spike. On subsequent 5-second recorder benchmark runs across emulators (PR #76), API 36
  reached 829 ticks/s idle (p50 0.5 ms, p99 2.0 ms, max 5.3 ms, 0.24 % CPU) and 719 ticks/s under 4 busy threads
  (p50 0.5 ms, p99 3.9 ms, max 11.1 ms, 0.28 % CPU), and API 28 reached 734 ticks/s idle (p50 0.6 ms, p99 2.1 ms,
  max 12.4 ms, 3.54 % CPU) and 930 ticks/s under load (p50 0.5 ms, p99 1.0 ms, max 6.4 ms, 0.86 % CPU). Caveat: on
  the API 31 emulator (`google_apis;arm64-v8a`), the 1 ms `Thread.sleep` ticker lagged by about 40 ms — reaching
  156 ticks/s idle (p50 12.4 ms, p99 39.8 ms, max 40.8 ms, 0.34 % CPU) and 24 ticks/s under 4 busy threads
  (p50 24.2 ms, p99 40.0 ms, max 41.9 ms, 0.08 % CPU). On a physical Xiaomi 12T (Android 15, API 35, `arm64-v8a`,
  5 rounds; [SDK recorder physical-device run, 5 December 2026](../verification/sdk-recorder-device-run-2026-12-05.md)),
  `pairNanoTime` cost 382.5 ns/op (376.9–386.1 ns) versus 39.0 ns/op (38.8–42.3 ns) for `pairCoarse` (14.0–14.1 ns
  while off), supporting the two-clock split and the 2 ms / 16 ms thresholds; the ticker reached 863 ticks/s idle
  (p50 0.56 ms, p99 1.30 ms, max 1.65–4.07 ms) and 822 ticks/s under 4 busy threads (p50 0.57 ms, p99 3.01 ms,
  p999 5.22 ms, max 3.53–13.32 ms), though ticker CPU was higher than on emulators at 5.54–7.10 % of one core
  idle (4.54–6.32 % loaded). In PR 16 (`#84`), the threshold review kept **2 ms** (app/boundary), **16 ms**
  (deep/library), **1 ms** (semantic), and the **1 ms** ticker sleep unchanged for v1 (keeping `CLOCK_LOCK` so the
  no-zero-or-stale-start guarantee across restarts holds); the "about 10 ms" coarse-clock lag holds through `p999`
  on the Xiaomi 12T (loaded maxima up to 13.32 ms, still under 16 ms), and the 5.54–7.10 % ticker CPU cost while
  recording — along with a 2 ms ticker sleep option — is recorded here and in `docs/limitations.md` as a known cost
  and future tuning point (requiring a fresh physical-device measurement before switching). See
  [Probe scopes, threshold review, and overhead gate, 6 December 2026](../verification/probe-scopes-overhead-gate-2026-12-06.md).
- **Thresholds.** 2 ms for method spans in app and boundary methods (`nanoTime()`), 16 ms (one frame) for
  non-boundary library and `deep`-scope method spans (coarse clock), and 1 ms for semantic spans (configurable via
  `lionscope { methods { ... } }` and carried into the SDK via `LionscopeBuildInfo`). Revisited with `#76`'s
  Xiaomi 12T physical-device numbers in `#84` and kept unchanged for v1 (see
  [Probe scopes, threshold review, and overhead gate, 6 December 2026](../verification/probe-scopes-overhead-gate-2026-12-06.md)).
  A session-end hot-package report (accumulated strictly on the recorder's sender thread and emitted via `Log.i`
  under tag `Lionscope`, alongside the build-time `[Method probes]` summary in the instrumentation report) lists
  the hottest packages and suggests `exclude` entries.
- **When it is on.** The recorder is off (one volatile read per exit) until the runtime is eligible: main
  process, debuggable, and a profiling session or the startup window. Its static initializer touches no
  `Context` and does no I/O, because instrumented code runs in `attachBaseContext` and ContentProviders before
  `LionscopeInitializer`, often on the main thread under StrictMode. Debuggable needs no run-time check: the
  plugin instruments only debuggable variants, and it generates a `LionscopeBuildInfo` class holding the main
  process name from the merged manifest, which the recorder reads once by class name. On API 28+ the recorder
  compares it with `Application.getProcessName()`, a static call without I/O. On API 23–27 only
  `/proc/self/cmdline` gives the name, so the recorder treats the process as eligible from the start and
  `LionscopeInitializer`, which runs only in the main process, confirms it; a process where the initializer
  has not run when the startup window ends drops its buffer and turns the recorder off. Switching the recorder
  off does not remove the cost of the injected code (see Evidence), so scope is a build-time decision.
- **Startup buffer.** From process start until the first verified profiling session, or until the startup
  window ends (30 s), the recorder keeps spans, aggregates and screen visits in memory, as `StartupTracker`
  already does for launch milestones. A verified profiling session is a welcomed session whose welcome carried
  a valid link proof, the gate `NetworkCapture` already uses; a verified link without a session is not enough.
  The buffer is sent only into such a session on protocol 16, marked `startup: true`, and dropped when the
  window ends without one. The buffer is bounded (the span ring's 8 192 entries; aggregates are a fixed table)
  and never written to disk.
- **Trace sections.** Semantic spans also emit `android.os.Trace` sections, but only on API 29+ while
  `Trace.isEnabled()` is true (19 ns per check), and only for kinds the platform does not already trace: HTTP,
  image, task, Compose and custom spans. SQLite statements and inflation already appear in Perfetto through
  the platform's `database` and `view` atrace categories, so the SDK adds no second slice for them. Spans that
  cross threads (an HTTP call) use `Trace.beginAsyncSection`/`endAsyncSection` with the span id as cookie.
  Each span the SDK also emitted as a section carries `sectioned: true`, and the server's export skips those,
  so nothing is drawn twice. Method spans cannot become sections because the threshold is known only at exit;
  they reach Perfetto through the export.
- **Overhead note.** At session start the SDK times a short probe loop and reports it with call counts. That
  is a warm-JIT lower bound: the measured cold-start cost of the agreed skip list was mostly independent of
  recording. The summary words it "at least".
- `lionscope-noop` also ships the probe and hook classes with empty bodies, so an instrumented variant that
  resolves the no-op artifact by mistake degrades instead of failing with `NoClassDefFoundError`.
  `NoopParityTest` covers them. Because the stubs share the SDK's package, the release check looks for
  injected call sites and debug-only classes, not for the package.

### Network auto-capture

- **OkHttp: exit hook on `OkHttpClient.interceptors()`.** OkHttp reads `client.interceptors` on every call to
  build the chain, so a hook at the exit of that getter in `okhttp3.OkHttpClient` (one class, callee side)
  decides per call. It returns the client's list with the Lionscope auto-interceptor appended as the **last
  application interceptor**, so it records the request as the app's interceptors left it and mocks still pass
  through them. The result is cached per client list (by identity), so a call costs one lookup.

  _Observed in #77 (SAGP 6.28.0):_ the Sentry Android Gradle plugin adds `SentryOkHttpInterceptor` inside
  `RealCall.getResponseWithInterceptorChain`, after `client.interceptors()` returns and before
  `RetryAndFollowUpInterceptor`. The effective chain is
  `[app…, Lionscope, SentryOkHttpInterceptor, RetryAndFollowUpInterceptor, …]`. Each request is still recorded once.
  Lionscope records it before Sentry adds `sentry-trace`/`baggage`, and Lionscope mocks answer before Sentry's
  interceptor runs. A `SentryOkHttpInterceptor` added by hand on `OkHttpClient.Builder` stays before Lionscope. The
  cached result is held weakly, so a call costs one lookup and sometimes rebuilds the list.

- **Ordering after `newBuilder()`.** `newBuilder()` copies `client.interceptors` through the same getter, so
  the copy already holds the auto-interceptor, and `newBuilder().addInterceptor(auth)` would leave it before
  `auth`. The hook therefore always strips every auto-interceptor from the list and appends one at the end:
  the derived client gets `[auth, lionscope]`.
- **Dedupe with the manual interceptor.** If the client's `interceptors()` or `networkInterceptors()` already
  contains `Lionscope.okHttpInterceptor()` (the shared instance), the hook strips the auto-interceptor and
  adds nothing, so the app's own placement wins and each request is recorded once (a manual network
  interceptor records but never mocks, as today).
- **Why the getter, not the constructor or `networkInterceptors()`.** The round-1 spike hooked
  `OkHttpClient(Builder)` and recorded each request once for a manual client, a `newBuilder()` copy, a plain
  client, Retrofit and `OkHttpClient()`, but a constructor hook freezes the interceptor's position at build
  time, which caused the `newBuilder()` ordering bug above. The getter hook was proven by the JVMTI spike at
  runtime (it also covered clients built before the agent attached); the plugin version is not spiked yet, so
  the OkHttp PR (PR 9) re-runs the full dedupe matrix, ordering cases included. Android Studio's Network
  Inspector hooks `networkInterceptors()` and puts its interceptor first; Lionscope stays an application
  interceptor because its mocks must answer before the network and after the app's own interceptors.
- **Not covered:** libraries that shade OkHttp under another package, and OkHttp 3.x (decided from the library
  table at build time).
- **HttpURLConnection: call-site hooks.** `java.net.URL` is a platform class in `android.jar`, which the AGP
  Instrumentation API cannot change, so the getter-style hook Android Studio uses at runtime is not available
  at build time; this is the one place the plugin rewrites call sites. `URL.openConnection()`,
  `openConnection(Proxy)` and `openStream()` call sites become static calls to
  `io.github.risyadul.lionscope.hooks.UrlHooks`: the two `openConnection` hooks call the original method and
  wrap an `HttpURLConnection`/`HttpsURLConnection` result in a delegating wrapper, while `openStream()` opens a
  wrapped connection through `openConnection()` and returns `wrapper.getInputStream()` (finalizing any 4xx/5xx
  response if `getInputStream()` throws, since the caller holds no connection reference). The wrapper records
  method, URL, headers, timings, sizes and failures, with bounded tee streams that follow the existing body
  policy. Only `HttpURLConnection` results are wrapped; `file:`, `jar:` and `content:` URLs pass through
  untouched. The wrapper delegates every method, including the HTTPS-only ones (`setSSLSocketFactory`,
  `setHostnameVerifier`, `getCipherSuite`, …) and the streaming modes (`setChunkedStreamingMode`,
  `setFixedLengthStreamingMode`). If wrapping fails, the original connection is returned. Call sites in every
  class are rewritten, including `kotlin.io` (`URL.readText()` calls `openStream()` inside the stdlib),
  whatever the probe scope. The spike rewrote and counted the two `openConnection` forms only; neither
  `openStream()` nor the wrapper was built.
- **Still not captured:** Cronet, Ktor's CIO engine, WebView, gRPC's own transports, native code, and
  `HttpURLConnection` opened inside platform classes or through reflection.
- **Startup requests.** `NetworkCapture` stays inactive until a verified profiling session starts (a welcomed
  session whose welcome carried a valid link proof), so requests made during cold start (SDK init, config
  fetches) were dropped. With auto-capture they go to a startup buffer: at most 256 exchanges and 2 MiB
  including bodies (text bodies up to 64 KiB each, as today, redacted the same way), kept in memory from
  process start until such a session starts or the 30 s startup window ends. They are sent only into a
  verified profiling session, the same gate as live capture, marked `startup: true`, and dropped otherwise.
  Bodies follow ADR 0004's Network bodies permission when they arrive, as live bodies do. Mock rules cannot
  apply to them, because they arrive with the session.
- **Third-party traffic and bodies.** Auto-capture records SDK traffic (analytics, auth, uploads) that the
  manual interceptor never saw. Every request carries metadata and the library that built the client or opened
  the connection, from the library table. Bodies follow ADR 0004's Network bodies permission unchanged.
  `lionscope { network { exclude(...) } }` takes package prefixes (no hook for clients that library builds)
  and hosts (recorded as metadata only), and the dashboard filters by library. `docs/security.md` and
  `docs/limitations.md` say that auto-capture includes third-party traffic.
- **Interaction with other network plugins.** Some APM and analytics plugins rewrite the same
  `URL.openConnection()` call sites (Firebase Performance Monitoring, for one) or add their own OkHttp
  interceptors (Sentry's Gradle plugin can). If another plugin's visitor runs first, Lionscope's visitor sees
  that plugin's static method instead of `URL.openConnection()` and misses the call; if Lionscope runs first,
  the other plugin may wrap Lionscope's wrapper. Which order AGP uses for two `AsmClassVisitorFactory`
  registrations was not verified. The plugin counts the call sites it rewrote and lists, in its build report,
  any call into a known APM wrapper it did not see; `network.httpUrlConnection = false` turns the rewrite off.
  The compatibility matrix below decides the defaults.

### Automatic Room registration

- **Hook.** An exit hook on Room 2.x's `androidx.room.RoomDatabase.Builder.build()` (library scope, callee
  side) passes the built database to `RoomHooks.built(db)`. That covers `Room.databaseBuilder`,
  `inMemoryDatabaseBuilder` and every database a library builds (WorkManager's, for one), in any process; only
  the main process's registry is read.
- **Name.** The open helper's database name (`db.openHelper.databaseName`, the file name such as `shop.db`).
  An in-memory database has none and gets a generated name from its class: `ShopDatabase (in-memory)`, then
  `#2`, `#3` for more instances. Two databases with the same file name in different directories get the same
  suffixes.
- **With a manual call.** Registration is keyed by instance as well as name.
  `Lionscope.trackDatabase(name, db)` for an instance the hook already registered replaces the automatic
  entry, so the app's name wins and the instance is listed once; the hook skips an instance the app registered
  first. Registering a name again still replaces it.
- **Library databases.** The database class's package is looked up in the library table, and a database whose
  class is not in an app package is listed with its library (`lib: "androidx.work:work-runtime"`) and status
  `ok`, so the dashboard and the storage tools read it and run SQL reads on it exactly as on an app database
  (today they treat any status other than `ok` as unreadable). Library databases are read-only in v1: writes
  and write SQL are refused with `read_only:library`, from the existing `read_only:<reason>` family, and each
  table's schema gives the reason before a write is tried. Today's protocol accepts only fixed table reasons
  (`no_explicit_pk`, `pk_column`, `view`, …, or `unsupported:<what>`), so PR 2 adds `library` to them on
  protocol 16; on older links the SDK reports `unsupported:library`, which today's pattern accepts and the
  dashboard already shows as a reason. Editing WorkManager's tables can break the app's scheduled work in ways
  Lionscope cannot show.
- **Cap.** The registry tracks at most 32 databases and fills app databases first: when it is full, a new app
  database replaces the most recently registered library database. A database that does not fit is not listed;
  the listing's new `untracked` count says how many there are, and the dashboard shows "N more databases not
  tracked". Today's protocol caps a listing at 16 (`MAX_STORAGE_DATABASES`), and an older server rejects the
  whole `storageListResult` above that, so 32 applies only on protocol 16 links. On older links the SDK sends
  the first 16, app databases first, without the count.
- **Unsupported.** A database built with a `SQLiteDriver` (Room 2.7 `setDriver`) has no open helper: it is
  registered under its class name and listed as `unsupported:driver`, as today. Databases opened with
  `SQLiteDatabase` or `SQLiteOpenHelper` without Room are not registered.
- **Room 3.** Room 3 (`androidx.room3`) lives in another package and always uses a `SQLiteDriver`, so neither
  the hook nor `trackDatabase(RoomDatabase)` sees its databases. It is out of v1: a Room 3 app gets no
  automatic registration and no error, the plugin's build report says that Room 3 was found and not hooked
  (from the library table), and `docs/limitations.md` says so. Supporting it needs storage access through
  driver connections first (see [Future work](#future-work)).
- **Containment.** The hook keeps the database weakly, does no I/O and never touches the database on the
  caller's thread: it reads the name and stores a weak reference. A failure inside it is logged once and the
  app's `build()` result is returned as is.
- **Protocol.** Database listings gain optional `lib` and `auto` fields, and the listing an `untracked` count,
  sent only on protocol 16 links; older servers see the name only.

### Automatic navigation tracking

An exit hook on the `androidx.navigation.NavController` constructors calls
`io.github.risyadul.lionscope.hooks.NavHooks.created(this)`, a hook body like the others with a no-op stub,
which calls `LionscopeRuntime.trackNavigation`. That is already idempotent per controller and holds it weakly.
The hook runs before a subclass constructor (`NavHostController`) has finished, so the body must not touch the
controller on the calling thread: today's `trackNavigation` only posts to the main thread, and that stays a
requirement. A controller created before the SDK is installed (before `LionscopeInitializer`, which is rare)
is ignored, as a manual call that early would be; `docs/sdk.md` says so. That covers
`rememberNavController()`, `NavHostController` and `NavHostFragment`'s controller, and nested NavHosts are
tracked each. A controller created but never shown (a preview, a test) is harmless: it names no screen until
it has a destination in a resumed Activity. For Fragment-based navigation the existing rule still applies: the
tracked destination names the screen only while no app Fragment is on top. Voyager and Navigation 3 stay
untracked.

### Semantic hooks

- **SQLite.** Exit-and-entry hooks on `androidx.sqlite.db.framework.FrameworkSQLiteDatabase` and
  `FrameworkSQLiteStatement` (query, `execSQL`, `execute*`, `simpleQuery*`) produce `db` spans for Room and
  anything else on SupportSQLite, with the statement text truncated and literals left to the existing
  redaction rules. Raw `android.database.sqlite.SQLiteDatabase` callers are not covered in v1; on API 31+
  captures they appear through Perfetto's `database` category.
- **Inflation.** Call-site hooks on `LayoutInflater.inflate` and `Activity.setContentView`, because both are
  platform classes. They complement the existing `LayoutInflater.Factory2` tracker (API 29+), which misses
  inflations it is not installed for.
- **Startup work of third-party SDKs.** Third-party `ContentProvider.onCreate` and
  `androidx.startup.Initializer.create` run before `LionscopeInitializer`. In the `extended` scope those of
  third-party SDKs are probed in full as third-party code; in the `boundary` scope they are boundary methods.
  Providers and initializers in skipped packages (AndroidX's own, such as WorkManager's) are not probed in the
  `extended` scope. The startup buffer keeps their spans until a verified profiling session starts.
- **Lifecycle.** App Activity and Fragment callbacks are probed as app code; third-party
  `ActivityLifecycleCallbacks` and `FragmentLifecycleCallbacks` are boundary methods. Nothing is wrapped, so
  `unregister…` keeps working.
- **Images.** Callee hooks on Glide's and Coil's builders add a request listener next to the app's own
  (Glide's global request listener; Coil's event listener factory composed with the app's), giving `image`
  spans with the request's source and target size. The exact entry points per Glide 4.x and Coil 2/3 version
  are verified in the semantic-hooks PR (PR 14).

### Cross-thread and coroutine attribution

1. **Time window and thread (v1).** A span belongs to the visit whose monotonic interval contains its start.
   Main-thread spans and spans causally linked to the visit are its own work; other background spans are
   listed as "during this visit" with `approximate` confidence. This is cheap and covers work that third-party
   SDKs start on their own, without changing how any task is posted.
2. **Causal context (later PR, not v1).** The earlier draft wrapped `Runnable`s at `Handler.post*`,
   `View.post`, `sendMessage*`, `Executor.execute`/`submit` and `Thread(Runnable)` call sites. That breaks
   identity-sensitive APIs: `Handler.removeCallbacks(r)` and `View.removeCallbacks(r)` compare the posted
   object, so a wrapped runnable is never removed (duplicate work, use after destroy);
   `ThreadPoolExecutor.remove(r)` and `hasCallbacks(r)` fail the same way; a wrapper around a `Comparable`
   task throws `ClassCastException` in a `PriorityBlockingQueue`; `Message`s are pooled and must not be
   touched; and Compose and coroutines post thousands of tasks per second, so a wrapper is an allocation on a
   hot path. The later design does not wrap by default:
   - At a rewritten post or execute call site, record `(task identity → visit, posting library)` in a weak
     identity side table and pass the original object through unchanged. When the task's own `run()` is probed
     (a named `Runnable` class in app code or a boundary method), its entry looks itself up in the table.
   - Lambdas have no probed `run()`, so they would need a wrapper. A wrapper is allowed only while the
     recorder is on, never for `Comparable` tasks or `Message`s, and only together with rewritten
     `removeCallbacks`/`hasCallbacks`/`remove` call sites that look the wrapper up from the original. Removal
     from code the plugin did not rewrite (platform or dynamically loaded code) remains a risk, so this part
     ships only if a spike shows those call sites are rare in real apps.
   - The PR includes tests for `removeCallbacks` (Handler and View), `removeCallbacksAndMessages`,
     `ThreadPoolExecutor.remove`, `PriorityBlockingQueue` with `Comparable` tasks, and a coroutine dispatch
     benchmark.
3. **Coroutines (later PR).** Naive enter/exit breaks on `suspend` (one segment per resumption). Rewrite the
   stdlib's no-op `kotlin.coroutines.jvm.internal.DebugProbesKt` (`probeCoroutineCreated/Resumed/Suspended`)
   at build time, as the kotlinx-coroutines-debug agent does at runtime. That captures the visit at creation
   and tracks suspended versus running time for one logical coroutine span. Both classes ship in ordinary
   apps; whether the build-time rewrite works on Android was not verified.

### Compatibility with other bytecode plugins

Apps often apply other plugins that rewrite bytecode or generate code in the same build. The plugin is tested
with them in a TestKit matrix (each one alone with Lionscope, both apply orders, and all together on the
sample):

| Plugin                                                                          | What it changes                                                                        | What the test checks                                                                                              |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Firebase Performance Monitoring                                                 | Rewrites `URL.openConnection()`/`openStream()` call sites and instruments OkHttp calls | Both tools record each request once; no double-wrapped connection; build report lists call sites Lionscope missed |
| Sentry Android Gradle plugin                                                    | Optional instrumentation of OkHttp, Room/SQLite, file I/O and Compose                  | Interceptor order and dedupe; SQLite spans from both; D8 without warnings                                         |
| Hilt                                                                            | Rewrites the superclass of `@AndroidEntryPoint` classes                                | Probes and lifecycle spans on rewritten Activities and Fragments; no `VerifyError`                                |
| kotlinx-serialization, Parcelize                                                | Compiler plugins that generate serializers and `Parcelable` code                       | Generated shapes instrument and dex cleanly                                                                       |
| JaCoCo (AGP test coverage)                                                      | Coverage probes in app classes                                                         | Coverage and Lionscope probes together in a debug build with coverage on                                          |
| Datadog, New Relic or another APM plugin (one, chosen when the matrix is built) | Network and lifecycle instrumentation                                                  | Same checks as Firebase Performance                                                                               |

Each run requires a clean D8 build, an installed sample that starts on API 23 (when an image is available), 28
and 36 without `VerifyError` or "failed lock verification", and the network dedupe matrix in both tools.
Results and the visitor order AGP used are recorded under `docs/verification/`. Where a conflict cannot be
resolved, the plugin turns the conflicting hook off for that build and says so in its report instead of
failing the build.

### Third-party SDKs in tests and spikes

The spike used one third-party SDK (a session-replay SDK, obfuscated) and its numbers are reported as such
under [Evidence](#evidence). The design names no particular SDK. Tests, the corpus dex test and later spikes
use a set of common ones: Firebase Analytics and Crashlytics, Google Mobile Ads (Play services), Sentry, an
attribution SDK (AppsFlyer or Adjust), a messaging SDK (Braze), and a session-replay SDK (Contentsquare, as in
the spike). Each must instrument and dex without D8 warnings under every scope, and the corpus records its
calls per screen and its startup spans.

### Compose

`Composer.setTracer(CompositionTracer)` (runtime 1.2.0+, `@InternalComposeTracingApi`) receives
`traceEventStart`/`traceEventEnd` for every composable that the Compose compiler (1.3.0+) compiled with trace
markers, so composables need no instrumentation. Lionscope installs a tracer that keeps spans over a threshold
and per-composable counts. In round 1, a counting tracer saw 767 composable events while the Compose screen
loaded (122–247 of them 1 ms or longer, nested) with no measurable change in time to ready. Limits: the API is
internal (compile only against it and detect at runtime); a module compiled with the Compose compiler's
`includeTraceMarkers` turned off reports nothing; only one tracer can be set, which conflicts with
`androidx.compose.runtime:runtime-tracing`. Whether the newer recomposition tracing in runtime-tracing 1.13.0+
changes that conflict was not checked.

### Minimum API

| Area                              | API 23–27                                                      | API 28+                                                                 |
| --------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Hooks, probes and automatic setup | yes: plain bytecode (not run on 23–27; no image was available) | yes: spike checks passed on API 28 and 36, no verifier or lock failures |
| Composition tracer                | yes (in-process)                                               | yes                                                                     |
| `Trace` sections while tracing    | not emitted                                                    | API 29+ with `Trace.isEnabled()`                                        |
| Perfetto capture and merge        | no                                                             | 29+ supported (29–30: jank from FrameMetrics); 28 not in v1             |
| FrameMetrics (existing)           | 24+                                                            | yes                                                                     |

### SDK and protocol impact

- `lionscope`: new `probe` package (recorder, clocks, calibration, startup buffer) and `hooks` package
  (network, Room, navigation, semantic hooks), the HttpURLConnection wrapper, the composition tracer, visit
  ids, monotonic time on screen events, the database registry changes, and `spans`/`methodStats` batching on
  protocol 16 links. `Lionscope.okHttpInterceptor()`, `trackDatabase` and `trackNavigation` stay public for
  apps without the plugin.
- `lionscope-noop`: probe and hook ABI stubs. AndroidX Startup init is unchanged apart from switching the
  recorder on.
- A span carries `kind`, `name`, `lib`, `thread`, `startNs`, `durNs`, `parent`, `visit`, `sectioned`,
  `startup` and an optional `ref`; aggregates carry `lib`, `method`, `count`, `totalNs` and `maxNs`, plus
  session-level `calls` and `probeNsPerCall` for the overhead note. Spans arrive as nested ancestor chains, so
  they keep `parent` and the server derives self time. Aggregates are inclusive. HTTP exchanges gain `lib` and
  `startup`; database listings gain `lib` and `auto`, and the listing an `untracked` count.

## Server, protocol and MCP

From the server spike unless noted. Nothing in this section depends on Perfetto.

### Clocks

The existing SDK messages use wall-clock ms mapped with one adb `date` offset; they landed 11–58 ms away from
the true Perfetto intervals. Spans with `System.nanoTime()` ns landed on the same nanosecond, because the
trace's `ClockSnapshot`s map MONOTONIC exactly. That holds for semantic spans and for app and boundary method
spans; deep-scope method spans use the coarse clock and are off by up to about 10 ms. Each span batch (and
`hello`/heartbeat) carries an anchor pair `{monoNs, wallMs}` read back-to-back. Without Perfetto the server
maps monotonic → device wall → laptop time; with Perfetto it maps trace rows to MONOTONIC with
`to_monotonic(ts)`. Messages without `monoNs` keep wall-ms placement and are flagged `approximate`.

### Protocol 16

The repository is at device protocol 15. All new messages and fields are gated on a negotiated version of 16
or more. NDJSON lines stay at most 64 KiB, batched every 250–500 ms within the shared 100 lines/s budget.

```ts
{ type: 'spans', anchor: { monoNs: string; wallMs: number }, seq: number, dropped: number,
  spans: Array<{ id: number; parent?: number; visit?: number; sectioned?: true; startup?: true;
    kind: 'api' | 'db' | 'inflate' | 'lifecycle' | 'message' | 'task' | 'image' | 'compose' | 'method' | 'custom';
    name: string; lib?: string; thread: 'main' | number; startNs: string; durNs: string;
    ref?: { http?: number } }> }
{ type: 'methodStats', visit: number, truncated: boolean,
  rows: Array<{ lib: string; method?: string; count: number; totalNs: string; maxNs: string }>,
  calls?: number, probeNsPerCall?: number, untracked?: number }
{ type: 'screen', ts, screen, visit?: number, monoNs?: string } // optional new fields
{ type: 'hello', ..., anchor?: { monoNs: string; wallMs: number } } // optional clock anchor (v16 SDK)
{ type: 'heartbeat', ts, droppedMessages, anchor?: { monoNs: string; wallMs: number } } // v16 negotiated links
```

Nanosecond values are decimal strings because they exceed 2^53 on long-running devices. `visit` names the
screen visit everywhere. An SDK below 16 still gets a summary from screens, stalls, inflation, HTTP and
frames; an SDK at 16 talking to an older server never sends the new messages or fields. Golden fixtures cover
the new lines on both sides.

### Stores, summary and APIs

- Stores inside the 10-minute window: `SpanStore` (50 000 spans, 16 MB) and `MethodStatsStore` (500 visits ×
  top 200 rows, 4 MB, replaced per visit).
- A span belongs to the visit given by its `visit` field (causal) or, without one, to the visit whose
  `[enter, exit)` monotonic interval contains its start. Spans that cross a transition stay with the first
  visit and show as "carried over". Only main-thread spans and causally linked spans count as the visit's own
  work; other background spans are listed as "during this visit" with `approximate` confidence.
- **Time to ready** uses `Lionscope.reportFullyDrawn()` first, then `Activity.reportFullyDrawn`, then a
  heuristic flagged `approximate`. The spike's own mark showed that a heuristic picks up network and
  image-loading variance unrelated to the code under test.
- Summary engine `protocol/src/insights/screenSummary.ts` (pure, shared by dashboard and MCP): time to ready,
  main thread blocked (with Running/Runnable/Sleeping/IO from Perfetto when present), top libraries by
  main-thread span self time, network (by library, third-party traffic marked), DB, inflation, jank
  (app-attributed jank from FrameTimeline on API 31+; on API 29–30 FrameMetrics counts the jank and Perfetto
  only explains slow frames), GC. Each finding has a `confidence` (`measured`, `sampled`, `approximate`) and
  `sources`, plus notes such as "emulator: SurfaceFlinger jank dominates" and the instrumentation overhead as
  a lower bound. Overlaps are worded "during", not "caused by".
- HTTP: `GET /api/screens/visits`, `/api/screens/visits/:id/summary`, `/api/screens/visits/:id/timeline`
  (paged).
- MCP: `get_screen_summary` and `get_screen_timeline` (read). `get_summary` gains one headline per recent
  visit.
- **Permissions.** Summary and timeline reads need no new permission; request bodies inside them follow the
  Network bodies permission, and database labels follow Storage read.
- **Navigation.** Summary and Timeline live inside the Profiler workspace of ADR 0002: selecting a visit in
  Screens opens its Summary, with the Timeline as its drill-down and requests linking to Network. No new
  top-level workspace.

## Perfetto

Decided by the owner on 2026-12-05: Perfetto capture is supported on API 31+, with manual capture windows. A
follow-up spike on API 29 and 30 emulators (Google APIs images, userdebug) showed that capture, merge, export,
thread states, GC and app sections work there too, so API 29–30 is supported with the capture changes below.
Jank on API 29–30 comes from the SDK, not from Perfetto (see "Frames and jank on API 29–30" below). Real
Android 10 phones and OEM builds are not verified yet (see [Risks](#risks)). API 28 and below get the SDK-only
timeline. The summary, timeline, stores and MCP reads above work without any of this.

### Capture

The server records a Perfetto system trace over adb during a capture window that the user (dashboard) or an
agent (`capture_system_trace`) starts and stops, always with a `durationMs` cap. Every screen visit
overlapping the window gets Perfetto evidence. Capture is never automatic per screen visit, because
device-wide tracing costs battery and overhead. The server owns one config template and fills in only the
package and the duration: a 64 MB ring buffer for ftrace (sched, task, atrace
`am wm view gfx input dalvik res binder_driver aidl database network` with `atrace_apps` set to the package),
a 4 MB buffer for `process_stats` and FrameTimeline, and a hard `duration_ms` cap. The capture flow is meant
to be the same on every supported API level. The spikes ran the binary config on API 29 only (the API 30 and
31 captures used the text config), so P1's emulator E2E on API 29, 30 and 31+ is what verifies it:

1. **Binary config, always.** The server encodes the TraceConfig as binary protobuf, generated from the
   Perfetto protos rather than hand-coded field numbers (the spike's hand encoder got a field number wrong),
   and passes it on stdin: `perfetto -c - --background -o <file>`. Android 10's text parser rejects the whole
   config for one field it does not know (`compact_sched`), while the binary parser skips unknown fields and
   data sources, so one config serves API 29 to 36 with no per-API templates.
2. **Check that `traced` runs.** Before starting, the server reads `getprop init.svc.traced`. If the tracing
   service is not running (the default on many non-Pixel Android 10 phones), the capture fails at once with a
   typed "tracing service off" error that names the command to turn it on
   (`adb shell setprop persist.traced.enable 1`), instead of perfetto's
   `Disconnected from the Perfetto traced service`.
3. **Wait for the perfetto process to exit.** The server stops the capture with `kill -TERM <pid>` and pulls
   the file only after `/proc/<pid>` is gone, then checks its size. On API 30 the trace was written about 1 s
   after the signal, longer with big buffers; in the spike a pull right after the kill got 0 bytes, and
   deleting the file afterwards lost the trace.
4. **One fixed file name.** The trace is always `/data/misc/perfetto-traces/lionscope.pftrace`, read with
   `adb pull`. On Android 10 the shell may not delete it (SELinux), but `perfetto -o` overwrites it, so at
   most one leftover file stays per device; after the pull the server overwrites it with a minimal trace of
   about 0.1 s to shrink it. On API 30+ the file is deleted.

One capture runs per device, with cleanup on `stop_session` and server shutdown. Streaming with `-o -` through
`adb shell` also works on API 29–30 and leaves no file, but it keeps an adb process open for the whole capture
and still needs `pidof perfetto` to stop, so the fixed file is used on every API level.

| API   | On-device path                                                                                                                                                                                                        | v1 status                                                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 31+   | binary config, FrameTimeline available                                                                                                                                                                                | **supported** (spiked with the text config; binary config not yet run there)                      |
| 29–30 | binary config (Android 10 rejects unknown text fields); `traced` check (off by default on many non-Pixel Android 10 phones); stop after process exit; fixed file name (Android 10 cannot delete it); no FrameTimeline | **supported** (spiked on emulators; binary config run on API 29 only); jank from SDK FrameMetrics |
| 28    | binary config only, `-o -` crashes; the spike trace had no ftrace data                                                                                                                                                | not in v1; SDK-only timeline                                                                      |
| 23–27 | no `traced`                                                                                                                                                                                                           | not supported; SDK-only timeline                                                                  |

Lionscope never sets `persist.traced.enable` (a persistent device setting); where `traced` is off, it says how
to turn it on. The follow-up spike suggested setting it behind a consent prompt and restoring the original
value on `restore_device_settings` and `stop_session`; that is not part of v1 and is listed under [Future
work](#future-work).

### Frames and jank on API 29–30

Perfetto has no FrameTimeline before Android 12: the source is ignored and its tables stay empty. It cannot
see a frame's GPU and queue time or its present time, and cannot say whether the app or SurfaceFlinger dropped
it. Frame counts agree with FrameMetrics within about 2 %, but jank does not: in the spike on API 29,
`Choreographer#doFrame` to the end of `DrawFrame` found 26 frames over one vsync, where FrameMetrics counted
about 41 janky frames in the same run. So on API 29–30:

- Jank counts come from the SDK's FrameMetrics, the same source as today's Screens table.
- Perfetto explains a slow frame: which `Choreographer#doFrame` children (traversal, inflate, `RV OnBindView`,
  input) or RenderThread phases (`dequeueBuffer` waits, `DrawFrame`) took the time, and the main thread's
  state during it.
- Where no SDK is linked, Perfetto's CPU frame times are labelled "CPU frame time over N ms (presentation
  unknown before Android 12)" and use the device's measured vsync period instead of 16.67 ms.
- There is no app-against-system jank attribution. P1 adds this to `docs/limitations.md`, next to the API 31+
  FrameTimeline behaviour.

The clock merge works as on API 31+: appended MONOTONIC spans landed on the exact nanosecond of the
main-thread work, on the app's own thread, on both versions.

### Parsing

Use the native `trace_processor_shell` (Apache-2.0, about 15 MB per platform, pinned v59.1 with SHA-256 from
the official manifest), from `~/.cache/lionscope/trace_processor/<sha>` or the path in
`LIONSCOPE_TRACE_PROCESSOR`. Lionscope downloads it only after a one-time confirmation in the dashboard or the
CLI, never on an agent's request; the environment variable overrides the download. Run it one-shot per capture
(`query --no-agent -f queries.sql`) in a child process with a 10 s timeout and a 128 MB trace cap; a 9 MB
trace took 0.12 s and about 115 MB RSS. Queries use `thread_slice`, `thread_state`,
`actual_frame_timeline_slice` with `android_is_app_jank_type`, and `android_garbage_collection_events`. On API
29–30 the FrameTimeline queries are skipped and `android_frames` gives the CPU-side frame breakdown.
SurfaceFlinger counters are matched with GLOB patterns, because their names differ between versions, and the
app process is picked by the session's PID, not by name: a relaunch inside one capture gave two processes with
the same name. A long-lived `server http` mode is rejected because it opens a port. `SystemTraceStore` keeps 3
captures, 256 MB on disk in a temp dir, at most 8 MB of extracted rows each in memory.

### APIs and permissions

- HTTP: `POST /api/system-trace/start|stop`, `GET /api/system-trace`,
  `GET /api/system-trace/:id/export.pftrace`.
- MCP: `capture_system_trace` needs agent device control (it runs `perfetto` on the device);
  `get_system_trace` is a read.

### Export

The server appends Lionscope TrackEvent packets (builtin MONOTONIC clock, own sequence id, process tracks for
methods and screens) to the device trace bytes, skipping spans with `sectioned: true`. In the server spike,
spans written on the app's thread tracks stayed on those threads in trace_processor, while a TAR merge put
them on a duplicate process. A "Lionscope" child track under each thread (so SDK spans do not interleave with
atrace slices) is the intended layout; the API 29–30 follow-up tried it, and it is a separate track on the
same thread. Opening the result in ui.perfetto.dev was not verified. The export includes other processes' data
(sched, binder, system_server) without filtering in v1, and the download says so.

## Evidence

The method, every table and the raw data are in [Timeline instrumentation spike, 4 December
2026](../verification/timeline-instrumentation-spike-2026-12-04.md), which PR 1 adds with this ADR. In short
(round 2 on emulators: interleaved cold starts with a nonce per launch, n = 20 per build on API 36 and 8 on
API 28, plain build as control):

- **Agreed all-dependencies list.** Compose time to ready +14.0 % (+7.5, +19.7) on API 36, p 0.0002; Compose
  cold start +7.1 % (+3.9, +8.4) on API 28, p 0.004. The cost stays with the recorder off, so it sits in the
  injected code: dex +10.2 %, and 12–16 ms more from process start to `Application.onCreate`.
- **Extended list and boundary tracing.** No change survives the correction for eight comparisons on either
  API level. On API 36 the median changes were −0.7 % to +3.9 % (extended) and −1.2 % to +0.6 % (boundary); on
  API 28 the extended build's Compose cold start was +3.4 % (+0.2, +5.7), p 0.056. The data does not separate
  the two scopes. Dex grew 4.4 % (extended) and 0.4 % (boundary).
- **Resolution.** At n = 20 the 95 % intervals of the ratios were 9–21 points wide, so a real change of 5–8 %
  could pass unseen. The overhead gate under [Risks](#risks) uses four times as many runs.
- **Calls per screen (API 36).** Extended: 27 254 calls on the List screen and 15 379 on Compose, about 11 100
  of them into the spike's third-party SDK on each; boundary: 2 787 and 1 701, with 23 and 16 SDK calls.
- **Per call (warm JIT).** 4.6 ns (API 36) and 4.4 ns (API 28) per probe pair as measured, with the coarse
  clock in every method; v1 reads `nanoTime()` in app and boundary methods instead (26 ns and 130 ns per read,
  under 1 ms per screen at their call counts). `Thread.currentThread()` cost 54 ns on API 36 and under 1 ns on
  API 28, so per-call choices wait for physical-device numbers.
- **Correctness.** ASM checks passed with no `VerifyError` and no "failed lock verification" in round 2 on API
  36 and round 1 on API 28, and the OkHttp dedupe matrix held.
- **"Ready" variance.** The slow tail appears in plain builds too (plain List ready 531–1 047 ms). Round 1's
  "+46 %" came from its fixed launch order and a ready mark that started at Activity construction.

## Consequences

- Setup shrinks to one plugin line plus the JitPack repository the SDK already needs: network capture, Room
  registration, Navigation tracking and the SDK dependencies need no app code. The manual calls keep working
  and win over the automatic ones.
- Network capture includes third-party traffic and startup requests. `docs/limitations.md` ("Network capture
  needs OkHttp"), `docs/security.md` and `docs/features/network.md` change with it.
- Storage lists every Room 2.x database, including library databases (read-only), up to 32 on protocol 16
  links. Room 3 databases are not listed. `docs/features/storage.md` changes with it.
- Instrumented debug builds grow (dex +4.4 % with the extended list here, +10 % with the all-dependencies
  list) and take longer after a plugin change. Release builds are unchanged and checked.
- The summary can rank libraries by main-thread time only through spans at or above the threshold; work below
  it shows as its parent's self time.
- Deep-scope method spans are accurate to about 10 ms; semantic, app and boundary spans stay exact.
- Background work is attributed to a visit by time and thread only, until the causal-context PR.
- The SDK and server move to protocol 16; older SDKs keep today's summary inputs.
- Lionscope publishes to a second registry (the Gradle Plugin Portal).

## Risks

- **Overhead.** The all-dependencies list cost 6–10 % on Compose even with recording off (and up to 14 % with
  recording on), and the extended default's cost is below what the spike could resolve, not zero: at n = 20 a
  5–8 % change could pass unseen.
  Mitigation: the overhead gate, run with the harness (PR 7) on the shipped scope before the method-scope PR
  (PR 16) merges and again for each later change to the default scope. On the API 36 reference emulator it
  runs 80 interleaved cold starts per screen for the plain baseline (the full debug SDK `:lionscope` with hooks
  and semantic spans active and only method probes disabled, not `:lionscope-noop`, so the gate isolates probe
  cost) and the candidate build, four times the spike's n,
  which roughly halves the intervals. That is about 320 launches, roughly 11 minutes at the spike's 2 s per
  launch, plus warm-up rounds and the builds. The candidate passes when, for TotalTime and time to ready on
  both screens, the median change is under +5 % and the upper bound of its 95 % interval is under +10 %. It
  fails when any lower bound is above +5 %. Anything else goes to the owner with the numbers. SDK startup cost
  (`:lionscope-noop` against the full SDK with probes off) is reported separately in the verification record as
  information and is not gated. API 28 runs at n
  = 32 and is reported, not gated. Also: a per-build off switch, an overhead note worded as a lower bound, and
  a hot-package report that suggests skip entries.
- **Coarse clock.** The ticker woke 171–214 times per second in the spike (nominally 1 000; each 1 ms sleep
  oversleeps) while a deep scope recorded, at 0.65 % of one core on the API 36 emulator and 1.2 % on API 28.
  It oversleeps more on an idle CPU: on the API 28 emulator the clock lagged up to 9.6 ms idle and 10.3 ms
  under load. Mitigation: deep-scope spans use a 16 ms threshold, app and boundary methods read `nanoTime()`,
  and the recorder PR (PR 8) measures the lag on physical devices; if the p99 lag on a reference physical
  device exceeds 10 ms, deep scopes switch to `nanoTime()` and accept its per-call cost.
- **Correctness.** An ASM bug ships into every class of the app. Mitigation: the constructor, monitor and
  optimiser-shape rules; a corpus test that instruments and dexes the third-party SDK set with no D8 warnings
  allowed; a per-package opt-out; hook bodies that contain their own failures.
- **Other bytecode plugins.** Another plugin can hide `URL.openConnection()` call sites from Lionscope, wrap
  its wrapper, or reorder interceptors, and AGP's visitor order between plugins is unverified. Mitigation: the
  compatibility matrix, per-hook switches, a build report of missed call sites, and turning a conflicting hook
  off instead of failing the build.
- **OkHttp getter hook.** It changes what `client.interceptors()` returns to app code that reads it (the list
  includes Lionscope's interceptor), and the plugin version is not spiked. Mitigation: the dedupe and ordering
  matrix (manual application and network interceptors, `newBuilder()` with added interceptors, Retrofit,
  Ktor's OkHttp engine, OkHttp 4 and 5), and the `network.okhttp` switch.
- **Room hook.** A library that subclasses `RoomDatabase.Builder` or a future Room that renames `build()`
  would bypass it; registration then falls back to the manual call. Room 3 apps get no Storage databases at
  all in v1, and their number will grow. Library databases are read-only to avoid breaking their owners.
  Mitigation: a Room 2.5–2.8 matrix, a WorkManager case and a Room 3 module in the sample, the build report
  line for Room 3, and the limitation in `docs/limitations.md`.
- **Startup buffers.** Startup requests and spans stay in app memory for up to 30 s. Mitigation: hard caps,
  the existing redaction, sending only into a verified profiling session, and dropping them otherwise.
- **Attribution.** Package-prefix attribution assigns shaded code to the library that ships it; 32-bit ids can
  merge two methods (about 1.6 pairs expected per 120 K methods); background counts are lower bounds;
  time-window attribution lists unrelated background work during a visit (marked `approximate`).
- **Build time and caches.** Changing plugin parameters re-instruments and re-dexes every dependency once;
  call-site hooks make every class instrumentable.
- **Internal APIs.** The Compose tracer and the coroutine probes rely on internal or compiler-facing APIs.
- **Release safety.** The plugin must never instrument a non-debuggable variant; the configuration check and
  the release check enforce it. The release check must also pass every legitimate release build, which uses
  `lionscope-noop` in the same package, so it looks for injected call sites and debug-only classes.
- **Perfetto.** `trace_processor` is a new binary downloaded on confirmation, exports contain other processes'
  data, and emulator jank figures are not meaningful.
- **Perfetto on API 29–30.** Support rests on Google APIs emulator images where `traced` was already on. Not
  verified: a real Android 10 phone with `traced` off (non-Pixel OEM), OEM limits on running `perfetto` from
  `adb shell` (for example HyperOS), and whether the advised `setprop persist.traced.enable 1` works on an
  Android 10 user build. OEM Android 11 images have the same gap, though `traced` is on by default there. Jank
  classification is weaker than on API 31+: FrameMetrics infers the deadline from frame timestamps, and
  nothing attributes jank to the app or the system. Mitigation: the typed "tracing service off" error, the
  limitation documented with P1, and the real-device check under Verification before API 29 support is
  announced.

## Verification per phase

- **Plugin:** ASM unit tests with golden bytecode for constructors, monitors, try/finally, `suspend` and
  lambdas; golden tests per hook (OkHttp getter, URL call sites, Room `build()`, `NavController`, SQLite,
  inflate); a corpus test that instruments and dexes the sample's runtime classpath and the third-party SDK
  set; AGP matrix builds (8.0, 8.9.1, latest 9.x); configuration cache and build cache runs;
  `lionscopeCheckRelease` and `bundleRelease` on the sample, passing with `lionscope-noop` (minified and not)
  and failing on a planted probe call and on a planted `LionscopeInitializer` entry; a test that a
  non-debuggable selected variant fails configuration; a test that a mismatched SDK version fails with both
  versions named; a test that a missing JitPack repository fails with the line to add; the initializer
  warning; Plugin Portal publishing dry run.
- **Compatibility:** the plugin matrix above, recorded under `docs/verification/`.
- **Recorder:** JVM tests for the method table (two threads first touching one method get one slot; the 75 %
  stop and `truncated`), per-visit aggregates (diffs across visit boundaries, max reset), the threshold, ring
  overflow, `dropped`, the startup buffer (window expiry, caps, no send before a verified profiling session)
  and eligibility (API 28+ process name; on API 23–27 a secondary process drops its buffer when the window
  ends); an on-device microbenchmark and a clock-lag test (idle and loaded) on emulators and at least one
  physical device.
- **Network:** the dedupe and ordering matrix as tests (manual application and network interceptor,
  `newBuilder()` + `addInterceptor`, `OkHttpClient()`, Retrofit, Ktor's OkHttp engine), MockWebServer tests
  for the HttpURLConnection wrapper (`openConnection`, `openConnection(Proxy)`, `openStream`, HTTPS), OkHttp 4
  and 5 runs, `file:` and `jar:` URLs left unwrapped, HTTPS-only methods and streaming modes through the
  wrapper, a cold-start E2E where requests made in `Application.onCreate` reach the dashboard once a verified
  profiling session starts (and none reach an unverified listener or a verified link without a session), and
  exclusion by package and host.
- **Storage:** Room 2.5, 2.6, 2.7 and 2.8 builds of the sample with two file databases, one in-memory
  database, WorkManager, a manual `trackDatabase` under another name (listed once, manual name), a `setDriver`
  database (`unsupported:driver`), 40 databases (32 listed, app first, and `untracked: 8` on a protocol 16
  link; 16 listed on a protocol 15 server, which must accept the listing), a library database listed `ok` with
  `lib`, readable and queryable, with writes and write SQL refused as `read_only:library` and its tables'
  read-only reason `library` on a protocol 16 link and `unsupported:library` on a protocol 15 server (which
  must accept the schema), and a Room 3 module (build report line, nothing registered, no error);
  `list_storage` E2E on API 28 and 36.
- **Navigation:** Navigation 2.7+ with `rememberNavController`, nested NavHosts, `NavHostFragment` and a
  `NavHostController` subclass; a golden test that the hook calls `hooks.NavHooks`; screens E2E without a
  `trackNavigation` call.
- **Overhead:** the gate under [Risks](#risks) (interleaved, nonce-tagged, 80 cold starts per screen and build
  on API 36, 32 on API 28, intervals and p-values), recorded under `docs/verification/`, for each change to
  the default scope, starting with the shipped extended list. The harness must first reproduce the spike's
  medians and p-values from its recorded runs.
- **Device:** sample E2E on API 36 and API 28 emulators (and API 23–27 when an image is available): no
  `VerifyError`, no "failed lock verification".
- **Server:** store and clock-mapping unit tests and the summary engine's table tests.
- **Perfetto:** a small synthetic fixture trace; fake-adb tests for the binary config, the `traced` check and
  its error, no pull before the perfetto process exits, and the fixed file name when `rm` is denied; manual
  emulator E2E on API 29, 30 and 31+ recorded under `docs/verification/`; a trace_processor round trip for the
  export. Before API 29 support is announced: a real non-Pixel Android 10 phone (user build) with `traced`
  off, to check the error, the advised `setprop` and `perfetto` from `adb shell`, and an OEM Android 11 phone
  where one is available.

## Delivery plan

Each PR carries its own documentation and a `CHANGELOG.md` `[Unreleased]` note, as AGENTS.md asks; the release
PR only assembles the release. Everything ships in one release, the Perfetto PRs (P1, P2) included; moving
them to a later release needs the owner's OK (see [Decisions confirmed](#decisions-confirmed-2026-12-05)). P1
and P2 block no other PR, so they can land in any order before the release PR.

| #   | PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Modules                                                          | Depends on   | Blocked by                                                                                   | Docs in the PR                                                                                                                                      | Verified by                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | This ADR, glossary terms (screen visit, span, summary, timeline, capture window, hook, probe, boundary tracing, third-party SDK) and the spike evidence                                                                                                                                                                                                                                                                                                                                                                                                                          | `docs/adr`, `GLOSSARY.md`, `docs/verification/`                  | –            | owner acceptance                                                                             | ADR, glossary, verification record                                                                                                                  | `format:check`, `docs:check`                                                                                                                                                                                                  |
| 2   | Protocol 16: `spans`, `methodStats` (with `truncated`), `screen.visit`/`monoNs`, anchor, `sectioned`, `startup`, `lib` on HTTP listings; storage listings gain `lib`, `auto` and `untracked`, the database cap becomes 32 on protocol 16 links while staying 16 below, and `library` joins the table read-only reasons on protocol 16 (older links get `unsupported:library`)                                                                                                                                                                                                    | `protocol`, Kotlin `Wire.kt`/encoders, fixtures                  | 1            | –                                                                                            | protocol notes                                                                                                                                      | fixture tests on both sides; negotiation tests: a protocol 15 server accepts what a 16 SDK sends it (at most 16 databases), a 16 link accepts 32; a protocol 15 server accepts a library table's `unsupported:library` schema |
| 3   | Server: `SpanStore`, `MethodStatsStore`, clock anchor mapping, label and library tables, library labels in Network and Storage                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `server`                                                         | 2            | –                                                                                            | `docs/architecture.md`                                                                                                                              | eviction and byte-cap tests, mapping tests, gateway line-rate tests                                                                                                                                                           |
| 4   | Plugin skeleton: the module, Plugin Portal publishing, variant selection and the debuggable check, dependency wiring with the strict version check and the missing-repository error, the release check, the merged-manifest initializer warning, `lionscope {}` with the per-build off switch. No bytecode changes yet                                                                                                                                                                                                                                                           | new `android-sdk/lionscope-gradle-plugin`, sample, CI            | 1            | –                                                                                            | plugin setup in `docs/sdk.md`, README, `docs/releasing.md`                                                                                          | TestKit on AGP 8.0, 8.9.1 and the latest 9.x; configuration and build cache runs; the release check cases under Verification; Portal publishing dry run                                                                       |
| 5   | Library table, hook-pass plumbing and build report: `lionscopeLibraries<Variant>` and the generated package → library class, `LionscopeBuildInfo` (main process name), the id → label table plumbing; the shared hook pass that every hook PR builds on (a hook `AsmClassVisitorFactory` separate from the probe pass, `isInstrumentable` that excludes Lionscope's own packages, the exit-hook and call-site helpers, and the golden-bytecode test harness); and the build report (hook counts, missed call sites, libraries found but not hooked, such as OkHttp 3 and Room 3) | plugin                                                           | 4            | –                                                                                            | `docs/sdk.md`                                                                                                                                       | TestKit: table contents for the sample's classpath, cache hits when the classpath is unchanged, report contents; golden-bytecode tests of the helpers on fixture classes; Lionscope's own classes left untouched              |
| 6   | Compatibility harness: TestKit and sample builds with Firebase Performance, Sentry, Hilt, kotlinx-serialization and Parcelize, JaCoCo and one APM plugin, alone and together, in both apply orders, recording the visitor order AGP used. Each later hook PR adds its rows                                                                                                                                                                                                                                                                                                       | plugin tests, sample, CI                                         | 4            | –                                                                                            | `docs/verification/` record                                                                                                                         | green with the plugin applied and no hooks yet; then per hook PR                                                                                                                                                              |
| 7   | Overhead harness: the spike's interleaved launch loop, statistics and phase split (`measure.py`, `analyze.py`, `phases.py`) ported to Node under `scripts/overhead/` like the repository's other scripts, driving sample builds with a chosen scope, with the gate rule as its exit code                                                                                                                                                                                                                                                                                         | `scripts/overhead/`, sample build types, CI job (manual trigger) | 4            | –                                                                                            | `docs/development.md` (how to run), `docs/verification/`                                                                                            | reproduces the spike's medians and p-values (within resampling error) from its recorded `runs-*.jsonl`; a plain-against-plain dry run on an emulator passes                                                                   |
| 8   | SDK recorder: probe and hook ABI with no-op stubs, `nanoTime()` and coarse clocks, the method table, per-visit aggregates, the span ring, the startup buffer and window, eligibility without a `Context`, calibration and the overhead note, visit ids and monotonic screen events                                                                                                                                                                                                                                                                                               | `lionscope`, `lionscope-noop`                                    | 2, 5         | –                                                                                            | `docs/sdk.md`                                                                                                                                       | the recorder tests under Verification, `NoopParityTest`, encoder fixtures, microbenchmark and clock-lag test on emulators and one physical device                                                                             |
| 9   | OkHttp: exit hook on `OkHttpClient.interceptors()`, strip-and-append ordering, dedupe with the manual interceptor, the OkHttp version gate from the library table, `lib` labels                                                                                                                                                                                                                                                                                                                                                                                                  | plugin, `lionscope`                                              | 3, 5, 6, 8   | –                                                                                            | `docs/features/network.md`, `docs/limitations.md`                                                                                                   | dedupe and ordering matrix on OkHttp 4 and 5, golden bytecode, Sentry rows of the harness                                                                                                                                     |
| 10  | HttpURLConnection: call-site rewrite of `openConnection()`, `openConnection(Proxy)` and `openStream()`, `UrlHooks`, the delegating wrapper (HTTPS-only methods, streaming modes, bounded tee streams under the body policy, non-HTTP URLs untouched), exclusions by package and host                                                                                                                                                                                                                                                                                             | plugin, `lionscope`                                              | 3, 5, 6, 8   | –                                                                                            | `docs/features/network.md`, `docs/security.md`, `docs/limitations.md`                                                                               | MockWebServer (HTTP, HTTPS, proxy, `openStream`, chunked and fixed-length streaming, failures), `file:` and `jar:` untouched, Firebase Performance and APM rows of the harness                                                |
| 11  | Startup network buffer: requests before a verified profiling session (256 exchanges, 2 MiB, 64 KiB text bodies) from both OkHttp and `HttpURLConnection`, flushed with `startup: true`, dropped when the window ends                                                                                                                                                                                                                                                                                                                                                             | `lionscope`, server Network listing                              | 9, 10        | –                                                                                            | `docs/features/network.md`, `docs/security.md`                                                                                                      | JVM tests for caps and expiry; cold-start E2E under Verification; bodies follow the Network bodies permission                                                                                                                 |
| 12  | Automatic Room registration: `RoomHooks`, the registry by instance, the 32 cap app-first with `untracked`, library databases `ok` with `lib` and `read_only:library` writes, the Room 3 report line                                                                                                                                                                                                                                                                                                                                                                              | plugin, `lionscope`, server and dashboard Storage                | 2, 3, 5, 8   | –                                                                                            | `docs/features/storage.md`, `docs/sdk.md`, `docs/limitations.md` (Room 3, driver databases)                                                         | Room 2.5–2.8 matrix, the storage cases under Verification, `list_storage` E2E on API 28 and 36                                                                                                                                |
| 13  | Automatic Navigation tracking through `hooks.NavHooks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | plugin, `lionscope`                                              | 5, 8         | –                                                                                            | `docs/sdk.md`                                                                                                                                       | Navigation matrix, screens E2E without manual calls                                                                                                                                                                           |
| 14  | Semantic hooks: SupportSQLite execution, inflate call sites, Glide/Coil listeners                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | plugin, `lionscope`                                              | 3, 5, 6, 8   | –                                                                                            | `docs/sdk.md`, limitations                                                                                                                          | bytecode golden tests, sample E2E spans per kind read from `SpanStore`                                                                                                                                                        |
| 15  | Probe injection and ASM rules: probe shape, constructor, monitor and optimiser-shape rules, trivial and size filters, the `@Composable` skip, method ids and the id → label table, the `all` scope with `include`, `exclude` and `deep`                                                                                                                                                                                                                                                                                                                                          | plugin, `lionscope`                                              | 5, 8         | –                                                                                            | `docs/sdk.md`                                                                                                                                       | golden bytecode (constructors, monitors, try/finally, `suspend`, lambdas), ASM correctness checks on API 28 and 36, corpus dex test on the sample classpath and the third-party SDK set without D8 warnings                   |
| 16  | Probe scopes: the `extended` default (Decision 4), `boundary` (with `androidx.startup.Initializer` and startup providers and initializers), thresholds, the overhead note and the hot-package report; probes on by default                                                                                                                                                                                                                                                                                                                                                       | plugin, `lionscope`                                              | 7, 15        | the overhead gate on the shipped list; thresholds revisited with PR 8's physical-device data | `docs/sdk.md`, limitations, `docs/verification/` (gate run)                                                                                         | the overhead gate, the full compatibility harness, the hot-package report on the sample                                                                                                                                       |
| 17  | Compose spans via the composition tracer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `lionscope`                                                      | 3, 8         | –                                                                                            | limitations (`includeTraceMarkers`, `runtime-tracing`)                                                                                              | JVM tests with Compose runtime, sample E2E                                                                                                                                                                                    |
| 18  | Summary engine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `protocol/src/insights`                                          | 2            | –                                                                                            | –                                                                                                                                                   | table tests per rule, old-SDK input, emulator notes                                                                                                                                                                           |
| 19  | MCP and HTTP reads: `get_screen_summary`, `get_screen_timeline`, `/api/screens/visits…`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `server/src/agent`, routes, CLI                                  | 3, 18        | –                                                                                            | `docs/agents.md`, skill references                                                                                                                  | tool tests, MCP listing test, `lionscope query` smoke                                                                                                                                                                         |
| 20  | Dashboard Summary and Timeline inside Profiler (mockup approved first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `dashboard`                                                      | 19           | –                                                                                            | dashboard docs                                                                                                                                      | `DESIGN.md` review, `npm run test:ui`                                                                                                                                                                                         |
| P1  | Perfetto capture on API 29+: the binary config, the `traced` check with a typed error, adb start and stop with a wait for the perfetto process to exit, the fixed trace file name, API gating, the trace_processor resolver with confirmation, version-tolerant queries, `capture_system_trace`                                                                                                                                                                                                                                                                                  | `server/src/perfetto`, `server/src/agent`                        | 3            | – (a real Android 10 phone check before API 29 support is announced)                         | `docs/features/`, security (the new dependency and the download), limitations (API 29–30 jank from FrameMetrics, no app-against-system attribution) | fixture trace, fake adb, a config round trip, manual API 29, 30 and 31+ emulator E2E, a real Android 10 phone with `traced` off                                                                                               |
| P2  | Perfetto merge into the summary and timeline (FrameTimeline jank on API 31+, CPU frame breakdown next to FrameMetrics on 29–30), and export                                                                                                                                                                                                                                                                                                                                                                                                                                      | `server`, `dashboard`                                            | P1, 18, 20   | –                                                                                            | security (export contents)                                                                                                                          | trace_processor round trip in CI, manual ui.perfetto.dev check                                                                                                                                                                |
| 21  | Release: version, `CHANGELOG.md` section, plugin and SDK published together                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `docs`, `CHANGELOG.md`, `skills`                                 | 1–20, P1, P2 | –                                                                                            | release notes                                                                                                                                       | `format:check`, `docs:check`, release checklist                                                                                                                                                                               |

**P1's protobuf toolchain.** The TraceConfig is encoded with `protobufjs`, which the server already installs
(7.6.6, through `@grpc/proto-loader`); P1 makes it a direct dependency pinned to that version. The subset of
Perfetto's config protos that Lionscope uses is vendored under `server/src/perfetto/protos/` from the same
Perfetto release as the pinned trace_processor (v59.1), with Perfetto's Apache-2.0 notice. No field numbers
are written by hand. A test encodes the template, decodes it again with the same protos, and compares it with
the expected config; the manual E2E checks that the device's `perfetto` accepts it on API 29, 30 and 31+.

Changes in this revision: the plugin base is split into the skeleton (PR 4), the library table and build
report (PR 5) and the compatibility harness (PR 6); the overhead harness has its own PR (PR 7); network
capture is split into OkHttp (PR 9), HttpURLConnection (PR 10) and the startup buffer (PR 11); method probes
are split into injection and ASM rules (PR 15) and scopes behind the gate (PR 16); PR 8 specifies the method
table, per-visit aggregates and eligibility; P1 names its protobuf toolchain; the release PR waits for P1 and
P2.

## Future work

- **Runtime JVMTI agent** as an add-on for debuggable builds that were not built with the plugin (QA builds,
  CI artifacts): attached over adb at session start or as a startup agent, calling the same hook bodies
  through a boot-classpath bridge, with the SDK still providing the recorder and transport. It needs its own
  decision on the native toolchain, the ABI set and OEM `run-as` behaviour, checked first on a physical
  device.
- **Causal cross-thread attribution** and **coroutine context**, as described under [Cross-thread
  attribution](#cross-thread-and-coroutine-attribution).
- **`Lionscope.install` injection** into the app's `Application` for apps that remove
  `InitializationProvider`, if users ask.
- **Turning `traced` on with consent.** The API 29–30 spike suggested setting `persist.traced.enable` behind a
  consent prompt, recording the original value in `DeviceSettings` so that `restore_device_settings` and
  `stop_session` put it back (the shell could set it on the API 30 emulator). Rejected for v1: Lionscope only
  advises the command, because the property persists on the device whenever the restore does not run (a server
  crash, a pulled cable). Reconsider only if the real Android 10 check shows that users struggle with the
  advice.
- **Room 3 and driver databases.** Room 3 (`androidx.room3`) and Room 2.7+ databases built with `setDriver`
  need storage access through `SQLiteDriver` connections, which Lionscope's Storage does not have. Room 2.8's
  `RoomDatabase.getSupportWrapper()` may lift `unsupported:driver` for Room 2 without that (not verified). A
  follow-up after v1.
- Raw `SQLiteDatabase` call sites, shaded OkHttp copies, OkHttp 3, Voyager and Navigation 3.

## Open questions

1. **Perfetto CPU sampling (`traced_perf`).** Should a capture window on API 31+ also record callstack samples
   of the app (`linux.perf` scoped to the package), as a complement to method probes for deep views of
   third-party SDKs, including native and background work? Not decided. Unverified: how well ART frames of a
   debuggable app unwind (interpreted and JIT), and the overhead next to atrace. _Recommendation: a spike
   after P1, then decide; method probes stay the source of per-library counts either way._
