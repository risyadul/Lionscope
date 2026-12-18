# Lionscope

Lionscope is a local workspace for profiling, inspecting, and operating a debug Android app.

## Language

**Profiler**:
The workspace for diagnosing app performance across a shared time axis, including screens, stalls, layout
inflation, and saved-state size.

**Layout Inspector**:
The workspace for examining an app's view hierarchy, layout sources, and view properties, including live edits.
_Avoid_: Inspector when it could also mean the Storage Inspector

**Network**:
The workspace for examining the app's HTTP requests and configuring mock responses or failures.

**Storage Inspector**:
The workspace for reading and editing the app's preferences and registered databases, labeled Storage in navigation.

**Query console**:
The SQL editor inside Storage for explicit queries and mutations on a registered database. Its result grid is a
read-only projection; SQL mutations have no row-editor compare-and-set or undo contract.

**Device**:
The workspace for viewing and operating the connected Android device or emulator.

**Screen visit**:
One stay on a screen, from enter to exit, identified by a visit id for grouping spans, method aggregates, and
findings.

**Span**:
One timed piece of work with a start time and duration, such as a network request, database query, layout
inflation, image load, Compose trace event, or method execution at or above threshold.

**Summary**:
The per-screen-visit findings list inside Profiler (time to ready, main-thread blocking, top libraries,
network, database, inflation, jank, and GC), produced from SDK data and enriched with Perfetto when present.

**Timeline**:
The per-screen-visit drill-down view inside Profiler that draws a visit's spans over time, alongside
overlapping Perfetto system trace evidence when present.

**Capture window**:
A bounded period, started and stopped manually from the dashboard or an agent, during which the server records
a Perfetto system trace over adb.

**Hook**:
A call the Lionscope Gradle plugin injects at one known library method or call site for automatic setup or
semantic capture (such as OkHttp, `HttpURLConnection`, Room, Navigation, SQLite, layout inflation, or image
loading).

**Probe**:
A timing entry/exit pair the Lionscope Gradle plugin injects into every non-skipped method of a configured
scope to collect per-method aggregates and spans at or above threshold.

**Boundary tracing**:
A lighter method-probe mode (`boundary`) that probes app packages in full while probing library classes
outside the skip list only on non-static, non-private methods overriding platform supertypes (`android.*`),
`androidx.startup.Initializer`, or `Runnable`, `Callable`, `Thread`, and `TimerTask`.

**Third-party SDK**:
Any library an app ships that it did not write (such as analytics, crash reporting, ads, attribution, messaging,
payments, or session replay), attributed per library in summaries, timelines, network, and storage listings.

**Recorded session**:
One profiling session written incrementally to disk while profiling runs (an append-only JSONL record log with an
atomic metadata sidecar), preserving whole-session visits, startup timings, 10-second resource buckets, and bounded
visit details beyond the live 10-minute memory window.

**MEASURED**:
A Reports claim backed directly by spans with `confidence: measured` and `visitAttribution: causal` on the waiting
path of that screen visit.

**SUSPECTED**:
A Reports claim backed by approximate, sampled, or interval-attributed data, or by a time correlation rather than a
causal span; its explanation states what would confirm it.

**Comparable**:
Two recorded sessions whose package name, device model, API level, emulator vs physical environment, renderer, SDK
version and options, app build type, and network type match, allowing direct per-screen timing comparison in Reports.

**Waiting path**:
Work on the critical chain a screen waited on before becoming ready, drawn solid in **Show details** and `Where the time goes`;
work running at the same time off that path is hatched (`Added no waiting`).

**Show details**:
The expandable per-visit inspection section in **Screens** showing TTID/TTFD, stalls, late frames, the virtualised
multi-thread **Step by step** waterfall (`VisitWaterfall`), and **Time per function**.

**Imported session**:
A session added through Sessions **Import a session** or `POST /api/reports/import`, storing `importedAt` in an
`<id>.import.json` sidecar (not in `<id>.meta.json`, so older Lionscope builds ignore it) and exposing it via the
Reports API so it keeps the original title and start time without being auto-picked as a default baseline in
Overview or Compare.
