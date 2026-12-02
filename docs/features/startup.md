# App startup: cold, warm and hot TTID and TTFD

Lionscope tracks how long the profiled app takes to become visible (**TTID** — Time To Initial Display) and ready for
interaction (**TTFD** — Time To Full Display), separated by **cold**, **warm**, and **hot** launch type and by
measurement source (**SDK** in-app vs **ADB** system).

## Without the SDK (ADB-only)

Even without the debug SDK installed, a profiling session captures system startup timings for the target package:

- **Logcat stream**: a lightweight filtered `logcat -v epoch` stream (`ActivityTaskManager:I ActivityManager:I *:S`,
  or legacy `threadtime` on API 23) parses:
  - `Displayed <package>/<activity>: +<duration>` (including Android 14+ `for user N` and `(total +...)`) as TTID.
  - `Fully drawn <package>/<activity>: +<duration>` as TTFD. Raw `Fully drawn` lines are stored as their own ADB
    observations and associated with a retained ADB `Displayed` row purely at read time (independent of arrival order)
    only when the implied origin (`ts - fullyDrawnMs`) uniquely identifies one `Displayed` row of the exact normalized
    component within `50 ms`; otherwise it stays a standalone ADB TTFD row (`ttidMs: null`) so attaching the profiler
    between TTID and TTFD never drops TTFD.
  - `Start proc <pid>:<package>/... for <hostingType>` (main process only). Only activity hosting types (`activity`,
    `top-activity`, `pre-top-activity`, `next-top-activity`) within a **10 s heuristic window** can classify that
    generation's **first** eligible `Displayed` as `cold`, and only when its component matches the displayed component.
    The first eligible `Displayed` consumes the generation's cold-claim opportunity even on a component mismatch (such
    as a redirecting launcher), so conflicting components and later revisits stay `unknown` unless `am start -W`
    independently classifies them. `service`, `broadcast`, and `content provider` starts always leave `Displayed` as
    `unknown`. Buffered `Start proc` boundaries arriving after a `Displayed` line still reconcile its classification.
- **Process tracker**: `pidof` / `ps` and `/proc/<pid>/stat` field 22 (`startTime`, in clock ticks since boot) track
  process generations and PID reuse. Each token carries its earliest sample timestamp: when a buffered `Start proc`
  boundary arrives, a token sampled at or after the boundary is reassigned to the new generation (and cleared from the
  earlier row), uncorroborated pre-boundary polls are dropped without blacklisting the token, and any contradicted token
  ownership across a boundary is cleared from both generations so neither can falsely link.
- **`am start -W`**: when the agent launches the app via `launch_app`, Lionscope captures host timestamps immediately
  before and after the shell call and stores the raw AM result (`LaunchState`, `TotalTime`, `ThisTime`, `WaitTime`).
  When millisecond clock calibration is active (`clockMeasured` with `'ms'` precision from `date +%s%3N` and modern
  `-v epoch` logcat — disabled for the whole-second `date` fallback), the pure read-time helper associates an AM row
  with a `Displayed` row over all retained rows only when exactly one `Displayed` of the exact normalized component
  falls inside `[before, after]` and `TotalTime` (and `ThisTime` when present) matches within `2 ms` (1:1). Otherwise
  the AM result stays its own ADB row. An output with only `WaitTime` keeps `amStart.waitTimeMs` with `ttidMs: null`
  and emits no marker. Non-launch outcomes (`Status: timeout`, "delivered to currently running top-most instance",
  "intent should be handled by the caller", "current activity is being kept for the user") are ignored; genuine "task
  has been brought to the front" hot launches are kept.

## With the debug SDK (device protocol 15)

When the debug SDK connects on negotiated device protocol 15, `StartupTracker` records lightweight timestamps
(`SystemClock.uptimeMillis()`) on the main thread with no synchronous Binder calls during initialization:

- **Process start & process token**: `Process.getStartUptimeMillis()` on API 24+ (falls back to `LionscopeInitializer`
  uptime on API 23). In parallel, the SDK reads `/proc/self/stat` field 22 (`processStartTicks`) once off the main
  thread and holds transmission briefly (up to a 500 ms bound) until that probe settles, keeping the token across
  replay; if the 500 ms bound elapses first, launches are transmitted tokenless and never backfilled. Each SDK process
  also generates one random 64-bit `processInstanceId` (for tokenless PID-reuse deduplication) and increments a
  monotonic per-run `revision` counter on every update so stale reports never overwrite newer state (such as TTFD).
- **Providers & `Application.onCreate`**: `LionscopeInitializer` runs during `ContentProvider` initialization and posts
  a first-queue-turn runnable to capture when `Application.onCreate` / app bind finishes.
- **API 35+ `ApplicationStartInfo`**: on Android 15+, the SDK reads historical `ActivityManager.getHistoricalProcessStartReasons`
  and registers its completion listener on a background thread, expressing all milestones and epoch timestamps relative to
  one OS monotonic origin (`START_TIMESTAMP_LAUNCH` / `FORK`), splitting `process_init`, `content_providers`, and
  `application_on_create` cleanly, and performing bounded post-frame history refreshes across the 60 s TTFD window so plain
  `Activity.reportFullyDrawn()` calls are captured too.
- **First Activity & first frame (TTID)**: `ActivityLifecycleCallbacks` records `Activity.onCreate` (`onActivityPreCreated` /
  `onActivityPostCreated` on API 29+, or `onActivityCreated` / `onActivityStarted` on API 23–28) and attaches a one-shot
  `ViewTreeObserver.OnDrawListener` once the decor view is attached to a window (safe on API 23–25) plus `postAtFrontOfQueue`
  to capture the first rendered frame.
- **TTFD (`reportFullyDrawn()`)**: hooks `ComponentActivity.getFullyDrawnReporter()` reflectively (skipping already-reported
  reporters and binding pre-draw readiness per Activity until the first drawing Activity is known), and also exposes
  `Lionscope.reportFullyDrawn()` for apps that report readiness directly.
- **Custom milestones**: call `Lionscope.markStartupMilestone("di_ready")` to attach up to **16 custom milestones**
  to the active startup run (within the **32 total milestones** per wire message, which also include built-in lifecycle
  milestones). Both `reportFullyDrawn()` and `markStartupMilestone()` exist in `lionscope-noop` so release builds
  compile unchanged (see [The SDK](../sdk.md)).
- **Background process starts & redirecting launchers**: process importance is probed asynchronously off the initializer
  thread (timestamped when sampled) and corroborated by API 35 `ApplicationStartInfo.getReason()`. If a Service or Job
  starts the process in the background and the user opens an Activity later without a foreground OS launch origin,
  Lionscope provisionally marks the launch warm with `ttidMs = null`, keeps only the observed in-app interval (whose
  phase/milestone endpoints still bound overlapping stalls and inflations), clears any stale `COLD TTID` timeline
  marker, and still lets a matching API 35 `COLD` record correct the provisional classification. If a trampoline/splash
  Activity starts the real launcher Activity and finishes before drawing, the launch origin is preserved until the
  destination Activity draws its first frame; an undrawn launch abandoned to the background ends cleanly and its stale
  draw listener is ignored.
- **Replay on cold connect**: the SDK retains up to 8 recent startup runs in memory and replays them once the TCP link
  completes a protocol 15 welcome, so the cold launch that started the app is captured even though the socket connects
  after `Application.onCreate`.
- **Correlated stalls and inflations**: the server and dashboard correlate main-thread [stalls](stalls.md) and XML
  [layout inflations](layouts.md) whose time ranges overlap each startup run (including observed SDK phase/milestone
  intervals when `ttidMs` is null).

Older negotiated links (device protocol 14 and earlier) skip the `appStartup` message automatically and continue working
with ADB-only startup capture.

## How runs are stored and linked at read time

Lionscope stores raw observations and resolves relationships in pure read-time helpers over **all retained rows**
before applying any time-range filter, so results are independent of arrival order and a narrow range filter cannot
manufacture links:

- **Single-source rows with stable IDs and atomic eviction**: every ADB `Displayed`, ADB `am start -W`, ADB
  `Fully drawn`, and SDK `appStartup` observation stays in its own row. SDK updates for the same
  `(pid, processInstanceId, runId)` update that SDK row in place when their `revision` is non-decreasing, and reconcile
  timeline markers (removing any marker whose measurement becomes null). At the 50-row cap, the server atomically
  evicts associated ADB units (`Displayed` + its associated `am start -W` / `Fully drawn` row) together, never
  broadcasts an evicted `appStartup` row, and sends `appStartupRemoved` with the evicted row IDs so connected dashboards drop them too. Eviction is
  authoritative on the server, and a dashboard fully converges on the next snapshot (reload or reconnect); a bounded history of evicted SDK keys prevents
  reconnect replays from re-inserting evicted runs.
- **Read-time AM ↔ `Displayed` and `Fully drawn` ↔ `Displayed` association**: over all retained ADB rows, a raw
  `am start -W` observation with a millisecond-calibrated `[before, after]` host window associates 1:1 with a
  `Displayed` row only when exactly one `Displayed` of the exact normalized component falls inside `[before, after]` and
  `TotalTime`/`ThisTime` match within `2 ms`. Likewise, a raw `Fully drawn` row associates 1:1 with a `Displayed` row
  only when its implied origin uniquely matches one `Displayed` of the exact component within `50 ms`. Associated rows
  count once in runs, stats, and timeline markers regardless of arrival order.
- **Read-time 1:1 cold linking & range filtering**: over all effective rows (after ADB associations), exactly one ADB
  `cold` row and one SDK `cold` row whose `pid` and kernel `processStartTicks` (`/proc/<pid>/stat` field 22 on ADB,
  `/proc/self/stat` field 22 on SDK) are both present and equal are linked into one display entry (`SDK + ADB` /
  `linked: true`), counting once in `runs` while keeping ADB system values and SDK in-app values separate without
  rebasing. Missing tokens, mismatched tokens, or multiple candidates stay unlinked (`processInstanceId` is used only
  for SDK deduplication, never for ADB linking). When filtering by `[from, to]`, a linked entry is included in `runs`
  if either source falls in range while each source's stats (`bySource.sdk`, `bySource.adb`) include only its own
  in-range measurements.
- **Warm and hot launches stay separate per source**: Android provides no shared launch identifier across logcat and
  in-app lifecycle callbacks for warm or hot launches. Lionscope lists the ADB observation (`ADB`) and the SDK
  observation (`SDK`) as separate rows and computes comparison statistics separately in `bySource.sdk` and `bySource.adb`
  so system and in-app timings are never mixed into one median.

## How cold, warm and hot are classified

Within each run, classification follows a deterministic priority:

1. **`application_start_info`** (API 35+ SDK): `ApplicationStartInfo.getStartType()` (`COLD` / `WARM` / `HOT`).
2. **`am_start`**: `LaunchState` from `am start -W` (or `cold` when launched after a force-stop).
3. **`sdk_lifecycle`**: first Activity created in the process = `cold`; Activity created after returning from background =
   `warm`; existing Activity restarted from background without `onCreate` = `hot` (configuration changes such as rotation
   are excluded).
4. **`process_start`**: ADB `Start proc` with an activity hosting type (`activity`, `top-activity`, `pre-top-activity`,
   `next-top-activity`) whose component matches the displayed component within a **10 s heuristic window** of that
   generation's initial `Displayed` = `cold`. Conflicting components and non-activity `Start proc` reasons (`service`,
   `broadcast`, `content provider`) stay `unknown`.
5. **`unknown`**: ADB-only `Displayed` without a matching activity `Start proc` or associated `am start -W` — Lionscope
   leaves the type as `unknown` rather than guessing.

## Dashboard and AI agents

- **Timeline**: each captured startup draws source-labeled **TTID** and **TTFD** markers (e.g. `SDK COLD TTID 420 ms`,
  `ADB COLD TTID 440 ms`) on the shared Profiler timeline, suppressing duplicate markers for AM-associated launches and
  removing stale markers if a correction clears a timing.
- **Startup tab**: compares **median TTID**, **median TTFD**, and **latest TTID** across **Cold**, **Warm**, **Hot**,
  and **Unknown** runs separately for **SDK (in-app)** and **ADB (system)** sources, lists individual runs (newest
  first) with source (`SDK + ADB` for read-time linked cold pairs, `SDK`, or `ADB`), classification provenance,
  `am start -W` timings, SDK in-app timings and phase breakdowns (`process_init`, `content_providers`,
  `application_on_create`, `providers_and_app`, `activity_launch`, `activity_on_create`, `first_frame`,
  `to_fully_drawn`), custom milestones, and overlapping stalls or layout inflations.
- **MCP and CLI**: `get_app_startup` (or `npx lionscope query app-startup`) returns bounded per-source summary
  statistics (`summary.sdk` and `summary.adb`: `count`, `latestTtidMs`, `minTtidMs`, `medianTtidMs`, `maxTtidMs`,
  `latestTtfdMs`, `medianTtfdMs`) and per-run metrics (`source`, `linked`, `linkedAdbId`, `type`, `ttidMs`, `ttfdMs`,
  `sdkOriginTime`, `sdkTtidMs`, `sdkTtfdMs`, `phases`, `milestones`, `amStart`, correlated stalls/inflations) filtered by
  `type`, `since`, `sinceMarker`/`untilMarker`, and `limit` so agents can compare startup before and after a change. See
  [Use with AI agents](../agents.md) and [Known limitations](../limitations.md).
