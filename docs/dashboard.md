# What the dashboard shows

Device/app selection and session Start/Stop controls stay in the top bar. A labeled left sidebar selects six
workspaces (a drawer on narrow windows):

- **Profiler**: CPU, memory and rendering charts on a shared timeline, logcat below them, and Screens, Stalls,
  Layouts, Startup and Saved State analysis tabs alongside. With a protocol 16 SDK, the Screens tab opens on
  per-screen **Visits** (with the aggregated **By screen** table one click away): selecting a visit shows its
  **Summary** in the side panel, and **Open Span Timeline** expands a wide multi-thread span timeline, span
  table, and span/HTTP inspector in the centre canvas while recording continues (`← Live charts` or `Esc`
  returns to the live charts). On Android 10+ (API 29+), capturing a Perfetto system trace from the Visit
  Summary's optional trace card overlays ruler-aligned FrameTimeline (API 31+) or CPU frame (API 29–30), ART GC,
  and main-thread state strips above the `main` lane, adds thread-state/GC/slow-phase sections, and enables
  **Export `.pftrace`** from both the summary card and timeline header (with a visible unfiltered-data notice,
  loading state, and error alert); see [System traces](features/system-trace.md). The device mirror is collapsible
  and becomes a drawer below 1280 px. Clicking a
  request on the timeline or an API span opens contextual request details without leaving Profiler; **Open in
  Network** continues in the dedicated workspace.
- **Layout Inspector**: the device and view hierarchy/property editor, with room for the tree and attributes.
- **Network**: Requests and Mocks, with the device mirror initially shown and available to hide.
- **Storage**: preferences and registered databases, with a source list, grid, row editor and SQL Query console;
  the device mirror
  starts shown and can be hidden independently from Network. See [Storage](features/storage.md).
- **Device**: the device screen and guidance for letting an AI agent operate it.
- **Report** (`?view=report`): dedicated single-session Profiling Report brief decoupled from the live
  Profiler, using the scoped _Editorial Performance Brief_ Light and Dark design system. Loads lazily on first
  visit (0 KB overhead on `/`) and hides the device mirror so screen streaming pauses while reading reports.
  Supports live/last-session snapshots and persisted reports (`~/.lionscope/reports/`), Save/Rename/Delete/Export/Import
  JSON, global Screen and Attribution filters, Executive Verdict & 5 KPI readouts, Top Impact Bottlenecks with
  jump-to-flame actions, main-thread attribution & Screen Pain Scorecard, embedded per-screen Flame View
  (`Time Order`, `Left-Heavy`, `Side-by-Side` + Span Inspector), synced uPlot overview charts, Supporting
  Evidence tabs (`Stall Offenders`, `Slow HTTP & DB`, `Layout Inflations`, `Startup Phases`), and **Compare
  (Before vs After)** mode for Saved vs Saved and Saved Baseline vs Live Session diffs (grouped
  `Critical`/`Warning`/`Info` condition checks or `Conditions matched`, Executive KPI deltas with deadband
  noise floors and evidence badges, main-thread attribution `pp` shifts, Swap Before/After, and sortable
  Screen/Library delta tables separating paired rollups from `Before only`/`After only` rows). See
  [Profiling reports](features/reports.md).

A running session keeps recording when workspaces change. Hidden charts stop drawing while retaining their
state, and Storage drafts survive workspace changes on the same app link. Switching apps or SDK connections
clears old Storage drafts. Each workspace is bookmarkable: `?view=inspect`, `?view=network`, `?view=storage`,
`?view=device`, and `?view=report` (plus optional `&reportId=<id>` for saved snapshots or
`&compare=1&before=<id|live>&after=<id|live>` for Before vs After comparisons); Profiler uses the
default address. Existing Inspector and Device bookmarks still work, and the viewer remembers the last workspace.

| Panel                                                 | Source                                                                                   | Interval |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------- |
| CPU % + threads                                       | `/proc/<pid>/stat`                                                                       | 1 s      |
| Memory (PSS: Java / Native / Graphics / Code / Other) | `dumpsys meminfo --local <pid>`                                                          | 3 s      |
| Frames (FPS, jank, p50/p90 frame time)                | `dumpsys gfxinfo <pid> framestats reset` (+ `/proc/uptime` for device-side elapsed time) | 0.5 s    |
| Logcat (app PID only)                                 | `logcat -v epoch --pid=<pid>`                                                            | stream   |
| Crashes (agents' `get_crashes`)                       | `logcat -v epoch -b crash -T <session start>`                                            | stream   |
| App startup (TTID, TTFD, cold/warm/hot)               | `logcat -v epoch` (`ActivityTaskManager`/`ActivityManager`) + `am start -W`              | stream   |
| Process start / restart / died markers                | `pidof <pkg>`                                                                            | 1 s      |

With the SDK installed in the app's debug build, the dashboard also shows:

| Panel                                             | Source (in-app SDK)                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------- |
| Screens lane + tint across all charts             | Activity / Fragment / DialogFragment lifecycle (top screen)                     |
| Rendering / Frame time (source `SDK`)             | `Window.OnFrameMetricsAvailableListener` (API 24+)                              |
| Frame breakdown (input … swap, delay, GPU)        | FrameMetrics stages, aggregated per 500 ms                                      |
| Per-screen table (frames, jank %, p90, top stage) | the above, grouped by screen                                                    |
| Per-screen visit Summary & Span Timeline          | Protocol 16 spans, method stats, HTTP and DB hooks (`GET /api/screens/visits…`) |
| Main thread lane (one bar per stall)              | Main-thread watchdog; StrictMode violations as ticks                            |
| Stalls tab (offenders, events, stack detail)      | Sampled main-thread stacks; StrictMode violations (opt-in)                      |
| Layouts tab, Inflate column, gold lane markers    | XML layout inflation timing (Android 10+)                                       |
| Startup tab + TTID/TTFD timeline markers          | In-app startup milestones (protocol 15) + ADB launch events                     |
| Views column (count and depth per screen)         | View hierarchy snapshot after a screen's first frame                            |
| Network tab, Network lane, mocks                  | `Lionscope.okHttpInterceptor()` in the app's `OkHttpClient`                     |

While SDK frames flow, `gfxinfo` polling pauses (no double observation, no `reset` clash); it resumes 3 s after
they stop. The dashboard shows whether the SDK is connected (and its version), or how to add it.

<img width="363" alt="Screens tab: per-screen frames, jank %, stalls and the dominant frame stage, sorted by jank" src="images/dashboard-screens.png">

<sub>The Screens tab ranks screens by jank % and names the dominant frame stage for each one (p90 and slow frames
join in when the panel is wider). Names come from the app's own screen alias when it has one (`home_tab`,
`legacy_page_1`), otherwise from the class.</sub>

<img width="363" alt="Stalls tab: watchdog threshold, StrictMode, inflation and RxJava tracking controls, offenders grouped by origin (an Input click, an RxJava observeOn chain, a coroutine), and the stall events with their lines (SlowWork.kt:16, AsyncWork.kt:42 and :37) and origins" src="images/dashboard-stalls.png">

<sub>The Stalls tab after tapping the sample's Home buttons that block the main thread (directly, from an RxJava
chain and from a coroutine) from the Device column, with the offenders grouped **By origin**: where the work came
from, how often and for how long. **By line** ranks the lines that blocked instead. Each stall is listed with its
duration, its line and its origin; with StrictMode on, disk and network violations join the list with their
stacks.</sub>

<!-- docs:added -->

## Each part in detail

- [Finding the line that blocks the main thread](features/stalls.md)
- [Perfetto system traces, overlays, and `.pftrace` export](features/system-trace.md)
- [Layouts: what inflating XML costs](features/layouts.md)
- [App startup: cold, warm and hot TTID and TTFD](features/startup.md)
- [Layout Inspector: pick a view, see where it came from](features/layout-inspector.md), and editing views live
- [Network: requests and mocks](features/network.md)
- [Saved state: what makes it too large](features/saved-state.md)
- [Operating the emulator or a physical device from the dashboard](features/device.md)
- [Changing the device's location](features/location.md)

<!-- /docs:added -->
