# Reports: which screen was slow, why, and did a change fix it

The live Profiler answers "what is happening right now" and keeps only the last 10 minutes in memory. **Reports**
answers the questions that come after a session: which screen was slow, by how much, what it was waiting for, and
whether a change made it faster. It is its own page at `http://localhost:8701/reports`, reached from the **Reports**
link in the Profiler top bar; **Live Profiler** in the Reports menu goes back. The decision behind it is
[ADR 0006](../adr/0006-reports-performance-dashboard.md).

Reports has four views in a single post-session Console workbench (system, light, and dark themes, keyboard navigation with visible focus, responsive layouts from `320 px` to `1440 px`, and strict `style-src 'self'` CSP with no runtime `<style>` injection):

- **Overview**: opens with the slowest screen (or a lower-median **Sometimes slow** highlight) and hero time to ready, a `Where its time goes` breakdown bar (showing overlapping steps and time with no recorded step) plus a change link to Compare against the previous comparable non-imported build when one exists (for example, `"0.70 s faster than 2.3.0"`), a compact **App start / Late frames / Other screens** summary (plus **Stability** when crashes or ANRs occurred), one raised canvas panel pairing **How long each visit took to be ready** across named zoom windows (`Whole session`, `First 5 min`, `Last 5 min`) and screen/status filters with a 200-row paged accessible table (`Show table`) and synced **Late frames per minute** bars, slowest-first screen ranking (marking estimates with `~`), and **What to look at first** separating `Measured` and `Suspected — not proven` findings with startup step details.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../images/reports-overview-dark.png">
  <img width="880" alt="Reports Overview in Console layout (synthetic app com.example.lantern): slowest screen hero timing, breakdown bar with unrecorded gap, App start and Late frames summary, combined visit scatter and late-frames canvas chart, screen ranking, and Measured vs Suspected findings" src="../images/reports-overview-light.png">
</picture>

- **Screens**: searchable (`Find a screen`) and sortable per-screen table with inline visit bars (`Each visit`) above a single raised detail panel showing **Where the time goes** (waiting path, parallel work, and unexplained time), **Why** (`Measured` and `Suspected` separated), **What to try**, and collapsible **Show details** (`Every step of one visit, on one time axis`: visit selector, TTID/TTFD/stalls/late frames, virtualised multi-thread `Step by step` waterfall with search, thread filter, start/longest order, waiting-path filter, short-sibling grouping, inline step facts and step zoom, plus collapsible **Time per function** that marks matching steps in the waterfall).

<img width="880" alt="Reports Screens view with synthetic data (com.example.details): sortable Screens table above Orders detail panel, expanded Show details virtualised multi-thread waterfall, and Time per function highlighting matching steps" src="../images/reports-screens.png">

- **Sessions**: sessions table showing app version, build, device, length, size, `Kept` / `Imported` / lifecycle status, and **Can be compared** eligibility against the selected session (with storage budget, oldest unkept eviction candidate, `Recorder off` notice when disabled, and **Import a session** in the header) beside a sticky detail panel (`Rename`, top slowest screens, **Open overview**, **Compare with**, **Keep** toggle, **Export**, collapsible **Everything recorded about it**, and isolated **Delete this session…** confirmation).

<img width="880" alt="Reports Sessions view with synthetic data: store usage header, recorded sessions list with compatibility status, and sticky session detail panel with Open overview, Compare with, Keep switch, Export, and isolated Delete" src="../images/reports-sessions.png">

- **Compare**: plain answer-first headline and hero timing delta above a compact **App start / Late frames / Same setup** summary, **Every screen, before and after** bar-diff comparison table (or **These two cannot be compared** table listing every setup difference), same-direction drivers separated into `Measured` and `Suspected` (**What probably drove it**, with **Open screen** links back to Screens), and collapsed **Show details** (`Every number side by side`). Imported copies are never auto-picked as a default baseline (though selectable manually in the pickers), and opening a link whose `After` session was deleted lets you recover or prompts cleanly rather than pairing an older, imported, or incompatible session.

<img width="880" alt="Reports Compare view with synthetic data (com.example.lantern 2.3.0 vs 2.4.0): plain answer-first verdict, hero delta, App start and Late frames summary, Every screen before-and-after bar diff table, and Measured vs Suspected drivers" src="../images/reports-compare.png">

The view, session, screen and compared pair live in the page address
(`?menu=…&session=…&screen=…&before=…&after=…`), so a link opens the same view, also after a reload.

## Sessions are recorded automatically

Every profiling session is recorded while it runs, from **Start** to **Stop**, with nothing to press. Lionscope
appends records to the session's file shortly after things happen, so a session longer than the Profiler's 10-minute
window keeps its first minutes. The session is listed in Reports straight away with the status **Recording**; it
becomes **Complete** when you stop it. A session the server could not finish (it was closed or crashed) is marked
**Interrupted** the next time the server starts and keeps every complete record already on disk; a last line cut
off mid-write is ignored. What was still in memory is lost: a visit is written about 2 seconds after it closes (so
late spans and delayed frame, breakdown, stall, and layout-inflate samples can join it; bounded 2,048-sample buffers
prune past the earliest open or grace-delayed visit), the current 10-second bucket when it ends, and records in batches,
so a crash usually costs the last few seconds of the session.

What a session holds:

- the app's package, version name and code, whether it is a debuggable build, the Lionscope SDK version and its
  options;
- the device model, API level, emulator or physical device, emulator renderer, refresh rate and cores, and the
  network type (Wi-Fi, cellular or none) and whether network mocks were on;
- each screen visit: when it opened and closed, its time to ready, late frames (`jankCount` matching live `get_summary`,
  i.e., `totalMs > deadlineMs`) and frozen frames (`>= 700 ms`, counted independently up to `total`), main-thread stalls, and
  what the screen waited for (API requests, database queries, layout inflation, main-thread work, images,
  third-party SDKs, other work), split into time on the waiting path and work running beside it;
- app startups (cold, warm and hot TTID and TTFD), measured by one source per session (see [App start](#app-start)):
  each SDK startup report, including one without times (for example a process started in the background), and each
  launch adb saw, with an `am start` result and the `Displayed` line of the same launch written as one row when the
  Profiler pairs them. Rows are written about 1.5 seconds after the launch, like other records; an update of the
  same source that arrives later (a late `am start` result or `Fully drawn` line the Profiler pairs with a written
  row, or the SDK's TTFD) is applied to the written row when the session stops normally, from the startup reports
  the recorder observed (its latest 200, always keeping the rows of written launches); the rewrite is skipped if the
  file would pass the session size limit. A launch that `am start -W` confirmed without reporting a time counts as a
  launch with no times;
- every 10 seconds: frames, CPU, memory and stalls, and the screen on top;
- for each screen, the spans and method statistics of its slowest visit and one near its median, for Show details
  (every closed visit is eligible, including force-stopped or span-less visits, which carry a plain `noStepsReason`
  explaining why steps were absent; `slowest` and `median` rank by `timeToReadyMs` among timed visits to match
  Screens, falling back to open duration only when a screen has no timed visits; both live selection and read/import
  re-resolution apply this rule so pre-fix sessions on disk and exports resolve accurately too, while live selection
  avoids moving the initial `median` alias on an exact two-visit tie);
- crashes and ANRs: when and on which screen only.

Screens, time to ready and the waiting-path breakdown come from the [Lionscope SDK](../sdk.md). Without the SDK a
session still records what Lionscope measures over adb (the 10-second buckets and the startups it sees), but no
screens, so Screens and the per-screen findings stay empty.

### Turning recording off

Recording is on by default. To turn it off for a server port, start it with `--disable-session-recording`; the
choice is saved for that port, and `--allow-session-recording` turns it back on (stop the running server first).
For one launch only, set `LIONSCOPE_RECORD_SESSIONS=0` (or `1`). See
[Configuration](../configuration.md#session-recording). With recording off, Reports still shows the sessions
already recorded.

## Where the files are

Sessions live in `~/.lionscope/reports/sessions/`, or under `LIONSCOPE_STATE_DIR` when it is set. Each recorded
session is two files: `<id>.jsonl`, the records in the order they happened, and `<id>.meta.json`, its header with the
title and the kept flag. Imported copies also write an optional `<id>.import.json` sidecar storing the import timestamp
outside `<id>.meta.json` and `<id>.jsonl` so older Lionscope builds ignore the sidecar and still read the store cleanly.
The folder is private to your user (`0700`, files `0600`). Nothing is sent anywhere: the Reports API answers only on the
loopback address, like the rest of Lionscope ([Security model](../security.md#session-recording)).

## Bounds, and which sessions are removed

One session holds at most 10,000 visits, 2 hours of 10-second buckets, 100 screens and 2 detail visits per screen,
and its `.jsonl` file at most 8 MiB, of which detail visits may use 4 MiB (the small `.meta.json` sidecar is
separate). A visit that is both the slowest and the near-median one has its details written once. When a session reaches a bound it stops adding that kind of record and says so in the file: Compare
notes that the pair hit a bound, so a cut-short session is never compared silently.

The store holds at most **30 sessions or 256 MiB**. When a new session needs room, the oldest sessions that are not
kept are removed first. A **kept** session is never removed automatically: keep a session in **Sessions** (Keep)
to hold on to a baseline. If the store is full of kept sessions, Lionscope stops recording new ones and shows a
notice in the dashboard and in the agents' `status` tool until you unkeep or delete a session. The session still recording
cannot be renamed, kept or deleted until it stops.

## Privacy and redaction

Lionscope filters what it writes. It never writes:

- HTTP headers or bodies, even when the Network bodies permission is on;
- logcat text, Storage values, or crash and ANR stack traces (crashes and ANRs keep only their time and screen).

Every label (span and visit names, database span labels, screen names, library and method names) is filtered as
it is written, and again on import:

- A URL in a label other than a database label keeps its host and a path template: path segments that look like
  identifiers (numbers, UUIDs, long hex strings, emails, tokens) become `{id}`, while other segments, such as a user
  name, stay. Its query string, fragment and user name or password are dropped.
- Values of sensitive-looking `name=value` pairs (`password=`, `token=`, `api_key=` and similar) and `Bearer …`,
  `Basic …` or `Token …` credentials become `‹redacted›`.
- With the Storage read permission off, database span labels and anything shaped like SQL read
  `[hidden: storage read disabled]`. With it on, database labels are kept, but each URL in them is replaced with
  `{url}`: from the scheme before its `://` (`https`, `ftp`…) up to the next ASCII space, tab or line break, or the
  end of the label. Other characters, such as a non-breaking or ideographic space or an invisible zero-width
  character, do not end it and are replaced too. Quotes, brackets and punctuation written right after a URL go with
  it, and so does any SQL that follows without a space. A raw ASCII space inside a URL (not valid in a URL) does
  end it, so the text after that space is kept. SQL without `://` is kept as written, and the credential filter
  above still applies to it.

The session's own text gets a lighter filter. The title, app version name, SDK version and device model only have
sensitive `name=value` values and credentials masked: a URL in them keeps its path, its other query values and its
fragment. A title you type with **Rename** is stored without that filter: only spaces at its ends are trimmed.

What is kept on purpose: screen, Activity and Fragment class names, method and library names behind Show details,
the hosts and path templates the app called, and the timings themselves. Before you share an export, open it and
check that it holds nothing you would not show.

Each session records which permissions were on when it started (Storage read, Network bodies). Turning Storage read
off during a session masks database labels from then on, even though the header still shows the starting value; the
[permissions](../configuration.md#permissions) are explained in Configuration.

## How to read MEASURED and SUSPECTED

Every claim in Reports carries one of two labels:

- **MEASURED**: the claim comes straight from a measurement. For what a screen waited for, that means spans the
  SDK measured on the screen's waiting path: work that ran before the screen was ready and that the screen waited
  for. "Catalog waited 820 ms for API requests" is MEASURED when those requests were measured spans on that path. A
  slow app start is MEASURED from its TTID, which needs no spans.
- **SUSPECTED · NOT PROVEN**: the claim rests on approximate, sampled or interval-based data, or on a time
  correlation, such as late frames clustering in the minutes a screen opened, a time to ready estimated without a
  fully drawn report, or main-thread work sampled by the stall watchdog. These panels have a dashed border and say
  **What would confirm it**: usually Show details, a call to `Lionscope.reportFullyDrawn()` or
  `Activity.reportFullyDrawn()`, or a [system trace](system-trace.md).

Reports never invents a number. A metric with no data reads **Not available yet** (for example a screen without a
time to ready), and a sample too small to judge reads **Not enough data**.

## Statuses and their thresholds

| What                                            | OK              | Sometimes slow                                   | A bit slow   | Slow                                                  |
| ----------------------------------------------- | --------------- | ------------------------------------------------ | ------------ | ----------------------------------------------------- |
| A screen's time to ready (median of its visits) | below 1 s       | median 1.5 s or less, at least one visit > 1.5 s | 1 s to 1.5 s | above 1.5 s                                           |
| App startup TTID (Android vitals limits)        | below the limit | (not used)                                       | (not used)   | cold 5 s or more, warm 2 s or more, hot 1.5 s or more |
| Late frames, as a share of the session          | below 5 %       | (not used)                                       | 5 % to 10 %  | above 10 %                                            |

**Time to ready** is how long a screen took from opening until it was ready to use: until the app called
`Lionscope.reportFullyDrawn()` or `Activity.reportFullyDrawn()`, or, without either, an estimate from when the
screen's activity settled — falling back across measured causal spans/stalls/inflates, SDK startup TTID, matching SDK
frame-breakdown buckets, and finally the first rendered frame (which is SUSPECTED). The late-frame status uses the whole
session's share of late frames; late frames clustering around screen openings only add a SUSPECTED note and never change
the status. Late-frame clusters compute per-minute rates over actual covered duration, require at least one full
non-open baseline minute (`60 s` or more), and merge screens that opened in the exact same minutes into one
`SUSPECTED` finding and per-screen claim naming every covered screen. Findings are
ranked by the time users lost: every ready visit's time over 1 s summed per screen, plus slow startups' time
over their limit and the estimated cost of clustered late frames. Each finding carries a typed `impact` object
(`extra_wait` with `extraWaitMs`/`extraWaitLabel` for screens and startups, vs `estimated_late_frame_cost` with
`estimatedCostMs`/`estimatedCostLabel` for late-frame clusters) so pages never mislabel late-frame costs as waiting
time. Estimated times carry `~` in summary figures, `Sometimes slow` highlights, rankings, and summary sentences; negative times and deltas
use Unicode minus (`−`). Headlines speak about the typical visit when an OK screen still has a visit of `1.0 s` or more
(naming the slower visit instead of saying every visit was OK) and note when some visits lacked a ready time. `slowestScreen`
is always the screen with the highest median time to ready, while lower-median `Sometimes slow` screens are returned
separately (including `timeToReadyEvidence` and `isEstimated`) and named in the session headline. Per-visit unexplained
waiting time and step overlap are computed on each timed visit and averaged so step averages + `unexplainedWaitingMs` −
`overlapWaitingMs` equal `meanTimeToReadyMs`. These thresholds
are fixed for now; making them editable is future work.

## Compare, and when sessions are "Not comparable"

Compare puts a **before** and an **after** session side by side. By default the after session is the one you
selected and the before session is the previous comparable one; the pickers and **Swap** change them.

Two sessions are compared only when the conditions that change timings match. They are **Not comparable** when
they differ in any of:

- the app's package;
- emulator versus physical device;
- the device model or the API level;
- the emulator renderer, or a software renderer (SwiftShader, lavapipe) on either side;
- the Lionscope SDK version or its options;
- the build type (debuggable or not);
- the network type, or network mocks on in one session and off in the other.

Missing information counts as a difference, even when it is missing from both sessions: an unknown device model,
API level, network type or build type makes the pair Not comparable, and so does an emulator renderer Lionscope
could not identify. The SDK version and options must be known on both sides too, except when neither session had
the SDK (two adb-only sessions can be compared).

A "Not comparable" pair lists every reason and shows no per-screen verdicts, because a difference there would say
more about the setup than about the change. Other differences are shown as notes but do not block the comparison: a
different app version (usually the change you are testing), refresh rates more than 1 Hz apart (when both are
known), session lengths that differ by 2 times or more, different permissions, a session that is not complete,
mocks on in both sessions, or a session that reached a bound.

For each screen both sessions opened, Compare takes the change in median time to ready:

- **Not available yet** when either session has no visit of that screen with a time to ready;
- **Not enough data** when either session has only 1 or 2 such visits (and for late frames when either session recorded fewer than 1,000 frames);
- **No real change** when the change is smaller than 100 ms or 10 % of the before median, whichever is larger;
- otherwise **Faster** or **Slower** (prefixed with **Probably** when either side used estimated times), with a MEASURED panel on why it changed (the waiting-path categories that moved in the same direction as the screen; steps moving the opposite way are tracked separately) and a SUSPECTED panel for drivers based on approximate timings.

### App start

Each session's startups are measured by one source. A session with any startup the Lionscope SDK reported, with or
without times, is measured by the SDK alone: adb rows written before its first SDK report are kept in the file but
ignored by every Reports figure (Overview's App start summary, Compare, and the time lost in Findings), and no
further adb rows are written. A session without one is measured by adb: an `am start -W` result and the `Displayed`
line of the same launch count once when the Profiler pairs them (same activity, the `Displayed` line inside the
command's time window on a calibrated clock, durations within 2 ms); otherwise each counts on its own. The two
sources are never matched or mixed, because they time a launch on different clocks. A screen's time to ready uses
only SDK startups (screens come from the SDK).

Known limits: in an SDK session, a launch the SDK did not report (for example one before the SDK started) is not
counted. In an adb session, when the device clock is not calibrated to milliseconds, or the `am start` and
`Displayed` durations differ, the Profiler does not pair them, so such a launch counts twice (a launch with only an
`am start` result still counts once). A session keeps at most 50 startup rows; adb rows written before the first SDK
report use part of that budget. If the server stops before the session finishes, recovery keeps whichever complete
version of the file was in place: the rows as first written, or the corrected file when the stop came after it was
swapped in (the swap replaces the file in one step). Files written by development builds before this rule may hold
an `am start` and a `Displayed` row for one launch of an adb session; Reports counts them as written.

Compare judges the median TTID of each launch type with the screen rules above, rather than the 5 ms / 25 ms latency
deadband ported from PR `#142` (see ADR 0006): **Not enough data** with fewer than 3 launches with a TTID on a side,
then **Not comparable** when one session was measured by the SDK and the other by adb (with that reason shown), then
**No real change** within 100 ms or 10 %, otherwise **Faster** or **Slower**.

## Export and import

**Export** (in Sessions, or in the header for the selected session) downloads one session as a single JSON file
holding exactly what is on disk, filtered as described in [Privacy and redaction](#privacy-and-redaction). Use it to
keep a baseline outside the store or to share a session, after checking what it contains.

**Import** (in Sessions) adds a session from such a file. Two size limits apply: the file you upload may be at
most 8 MiB, and so may the session's `.jsonl` as stored under its new id after filtering (filtering can make labels
longer or shorter). Lionscope checks it before storing anything: an empty file, a file that is not JSON, a file in
the wrong shape or one over either limit is refused, and Lionscope explains why it refused the file. An accepted
file goes through the recording filters again (so what those filters remove from a label stays removed, while text
they keep stays as it is in the file), gets a new id, keeps its original title and start time, and is marked Interrupted
if it was still recording. An imported copy writes `<id>.import.json` alongside `<id>.jsonl` and `<id>.meta.json`;
`importedAt` lives only in `<id>.import.json` and the Reports API (never in `<id>.meta.json`), so older builds ignore
the sidecar and still read the store. Imported
copies are excluded from default baseline selection in Overview's change link and Compare's default **Before** picker,
and are still selectable manually in the pickers. It counts towards the store
limits like any other session: to make room, the import removes the oldest sessions that are not kept, and when only
kept sessions are left it is refused until you unkeep or delete one.
