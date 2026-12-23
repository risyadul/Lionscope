---
status: accepted
---

# Lionscope Reports: a standalone performance dashboard

Accepted 2026-12-11. Implemented in PRs #158–#167 under epic #147 (issues #148–#157),
replacing epic #134, issues #135–#140, and PRs #141–#146. This decision amends
[ADR 0002](0002-organize-navigation-by-debugging-workflow.md) (Reports is a separate page at `/reports`, not a
workspace in the Profiler view switch), builds on the per-screen visits, spans, and method aggregates of
[ADR 0005](0005-record-per-screen-timelines-with-build-time-instrumentation.md), and follows the permission
settings of [ADR 0004](0004-enable-permissions-by-default-with-live-settings.md) (Storage read and Network
bodies).

Amended 2026-12-23 by [ADR 0007](0007-unify-obsidian-signal-shell-and-android-cli.md). The shared Obsidian
Signal shell replaces the separate Vite entry and Neutral palette. The
[visual Reports v2 amendment](#amendment-2026-12-21--visual-reports-v2) still governs the evidence,
analysis and low-text presentation.

Amended 2026-12-17 (epic #177, issues #168–#176): before Reports ships, the UI and parts of the analysis move to the
Console redesign; see
[Amendment 2026-12-17: Console UI and analysis updates](#amendment-2026-12-17-console-ui-and-analysis-updates).

First design mockup (2026-12-11, superseded by the 2026-12-17 redesign):
`https://claude.ai/artifact/9zHhxQjYk3ZUDkHG3xDPi4`

Approved Console prototype (2026-12-17): `prototypes/reports-redesign/` at `3212526` on local branch
`risanjayy/reports-redesign-mockup`.

Terms used throughout: a **recorded session** is one profiling session written incrementally to disk
(`~/.lionscope/reports/sessions/<id>.jsonl` with a `<id>.meta.json` sidecar) while profiling runs, keeping
whole-session facts beyond the live 10-minute memory window. **MEASURED** labels a claim backed directly by
spans with `confidence: measured` and `visitAttribution: causal` on the waiting path of that screen visit.
**SUSPECTED** labels a claim backed by approximate, sampled, or interval-attributed data, or by a time
correlation (for example, late frames clustering in minutes when a screen opened); its text states what would
confirm it. **Comparable** describes two recorded sessions matching on package name, device model, API level,
emulator vs physical, renderer, SDK version and options, app build type, and network type so their per-screen
timings can be compared directly.

## Problem

Lionscope answers "what is happening right now" well, but not "which screen was slow in that session, by how
much, why, and did my change fix it". The live data cannot answer it:

- Visits, spans, and sample streams use an in-memory 10-minute window (`BUFFER_WINDOW_MS`), and a new profiling
  session wipes them (a 14-minute session already loses its first minutes); app startups and transaction failures
  are kept for the whole session, but still only in memory.
- The app version, build type, and network type are not captured, so two sessions cannot be called comparable.
- The open Report stack (#141–#146, epic #134) snapshots that 10-minute window on demand, inside the Profiler
  shell (`?view=report`), with an editorial look the owner has dropped.

## Decision

Decided by the owner on 2026-12-11.

Build **Reports** as its own page at `http://localhost:8701/reports`, with its own entry bundle and its own
dashboard design (Grafana/Kibana-style panels, stat tiles, time charts, and tables). It reads **recorded
sessions** that the server writes to disk while profiling runs, not a snapshot of the live window.

The four menus: **Overview**, **Screens**, **Sessions**, **Compare**. All UI copy is in English. Plain language
first; every claim is labelled **MEASURED** or **SUSPECTED**; traces, flame graphs, and raw metrics sit behind
**Show details**.

We do not continue #141–#146 as they are. Their UI-agnostic parts are ported where they fit (see
[What happens to #141–#146 and issues #134–#140](#what-happens-to-141146-and-issues-134140)); the data model,
storage model, and UI are redesigned.

### Owner decisions (2026-12-11)

1. Every profiling session is recorded automatically, within the bounds in [Data model](#data-model); the
   oldest unkept sessions are removed first.
2. #141–#146 are closed and their useful parts are ported with credit (see
   [What happens to #141–#146 and issues #134–#140](#what-happens-to-141146-and-issues-134140)).
3. The plan is approved as ADR 0006 with epic #147 and one issue per PR (#148–#157).
4. Release #91 (Timeline 21: release the plugin and SDK together) is held until Reports (#147, ADR 0006) ships.

### Options considered

| Option                                                                      | Verdict                                                                                                  |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Keep `?view=report` inside the Profiler shell (#145)                        | No. The owner wants a separate page and design; it also loads Profiler state the report never uses.      |
| Snapshot the live window on "Save report" (#143)                            | No. Loses data after 10 minutes, and Sessions/Compare stay empty unless the user remembers to save.      |
| **Record each session incrementally to disk, derive insights at read time** | **Chosen.** Whole-session coverage, cheap files, and analysis can improve without migrating saved files. |
| Embed Grafana, or a full UI kit (MUI, Ant, Tremor)                          | No. Heavy, generic look, CSP friction; Tremor needs Tailwind, which the repo does not use.               |

> **Superseded in part (2026-12-17):** The "no full UI kit / no Tailwind" verdict in row 4 is reversed for Reports
> (`shadcn/ui` on Base UI with Tailwind CSS); see
> [Amendment 2026-12-17: Console UI and analysis updates](#amendment-2026-12-17-console-ui-and-analysis-updates).

## Architecture

```
SDK + adb ──► server stores (in memory, 10 min)
                 │
                 ▼  on every closed visit, startup, 10 s bucket
           SessionRecorder ──► ~/.lionscope/reports/sessions/<id>.jsonl (append-only)
                                                      │
          /api/reports/* (loopback, read + manage) ◄──┘
                 │
                 ▼
  protocol/src/reports/analysis  (pure functions: stats, status, findings, comparison)
                 │
                 ▼
  dashboard: reports.html → src/reports/  (separate Vite entry, lazy chunks)
```

Three layers, each testable alone:

1. **Recorded facts** (server, append-only). What happened, with no judgement.
2. **Analysis** (protocol, pure). Turns facts into medians, statuses, findings, and comparisons. Shared by the
   dashboard, a future CLI, and MCP tools.
3. **Presentation** (dashboard). Renders analysis output; never computes a verdict itself.

## Data model

`RecordedSessionV1` uses one JSONL file per profiling session. The first line is a header; each later line is
one typed record, so a crash loses at most the last line.

Startups are recorded as they settle (about 1.5 s after the launch, so the `am start` and `Displayed` rows of one
launch can be paired first), like every other record. Every SDK startup report is written, with or without times;
until the session's first SDK report, adb rows are written too, one per launch where the live Profiler's own
association (`resolveAdbAssociations`) pairs `am start` with `Displayed`. Which source a session is measured by is
decided at read time (see Comparison), so nothing is held back for a later SDK row and no side file is needed. A
same-source update that arrives after its row was written (a late `am start` result or `Fully drawn` line the
Profiler associates with it, or an SDK revision) is applied when the session finishes normally. The recorder keeps
the latest revision of the startup runs it observed (the last 200, never dropping the rows of a written launch),
refreshes each written row's line as updates arrive (following an `am start` or `Fully drawn` row to its `Displayed`
launch), and on finish rewrites the changed lines and swaps the file in atomically; a rewrite that would pass the
session byte limit is skipped. A session interrupted before or during the finish keeps whichever complete version of
the file was installed: the lines as first written before the rename, the corrected ones after it. A screen's
startup-derived time to ready uses SDK startups only. The 50 startup rows a session keeps are shared by both sources
until the first SDK report.

- **Header** (written at start, rewritten on finish via atomic rename of a small sidecar `<id>.meta.json`):
  - `id`, `schemaVersion`, `startedAt`, `endedAt`, `status` (`recording` | `complete` | `interrupted`), `title`,
    `kept` (user pinned it)
  - `app`: `packageName`, `versionName`, `versionCode`, `debuggable` (new, from `adb shell dumpsys package`),
    `sdkVersion`, `sdkOptions`
  - `device`: `model`, `apiLevel`, `emulator`, `renderer`, `refreshRateHz`, `cores`
  - `network`: type at start (`wifi` / `cellular` / `none`) and whether network mocks were active (new)
  - `privacy`: which permissions were on (Storage read, Network bodies), so the reader knows what was masked
- **Records:**
  - `visit`: `screenKey` (`kind:className:name`), label, enter/exit (session-relative ms), `timeToReadyMs`,
    `durationMs`, `ongoing`, frames (total, late, frozen), stalls (`count`, `blockedMs`), and a **breakdown**:
    time on the waiting path per category (API, DB, inflate, main thread, image, third-party SDK, other), plus
    parallel time per category. Each category carries `confidence` (`measured` / `approximate`) from the existing
    span fields: `waitingMs` counts `causal` and `main_thread` spans on the waiting path (both are the visit's
    own work blocking readiness per ADR 0005) while off-path and `during_visit` spans go to `parallelMs`, and
    `confidence` is `measured` only when every contributing span is `measured` and `causal`, otherwise
    `approximate`.
  - `startup`: type (cold / warm / hot), `ttidMs`, `ttfdMs`, source, phases.
  - `bucket` (every 10 s): frames total/late/frozen, CPU % (mean, max), memory PSS (max), stall count, current
    screen.
  - `detail`: compact spans and method stats for a **bounded set of visits**: the slowest visit of each screen
    and one near its median (replaced as better candidates arrive). Feeds the flame graph and span table behind
    Show details. A visit's payload is written once: when it holds both slots, the second gets an empty alias
    record that readers resolve to the visit's latest payload, so copies do not use the detail budget.
  - `crash` / `anr`: time and screen only, no stack text.
- **Privacy** (ported from #141): no logcat text, no HTTP headers or bodies, URLs redacted to host + path
  template before truncation, DB labels masked when Storage read is off, no stack text outside `detail` method
  names.
- **Bounds** (enforced by the recorder; the file records when it truncated):
  - Per session: 10,000 visits, 720 buckets (2 h), 2 detail visits per screen, 100 screens, 8 MiB.
  - Store: 30 sessions or 256 MiB. Oldest **unkept** sessions are removed first; kept sessions are never
    auto-removed. A full store of kept sessions stops recording with a visible notice, never silently.

> **Amended (2026-12-17):** R16 (`#174`) adds an optional imported marker (whether and when a session was imported)
> while keeping all existing recordings and exports readable and round-tripping; see
> [Amendment 2026-12-17: Console UI and analysis updates](#amendment-2026-12-17-console-ui-and-analysis-updates).

## Analysis

`protocol/src/reports/analysis/` is pure TypeScript, with no I/O, and is fixture-tested:

- **Per screen:** visit count, median, p90, fastest, slowest time-to-ready; status from thresholds; biggest
  time cost from the waiting-path breakdown.
- **Status thresholds (defaults):** OK `< 1.0 s`, A bit slow `1.0–1.5 s`, Slow `> 1.5 s` for time-to-ready;
  startup uses Android vitals limits (cold `≥ 5 s`, warm `≥ 2 s`, hot `≥ 1.5 s`); late frames use overall session
  percentage (OK `< 5 %`, A bit slow `5–10 %`, Slow `> 10 %`; clustering around screen opens drives only the
  `SUSPECTED` correlation note, never the status). Constants sit in one place; editable thresholds are future work.
- **MEASURED vs SUSPECTED:**
  - MEASURED: from spans with `confidence: measured` and `visitAttribution: causal` on the waiting path of that
    visit.
  - SUSPECTED: anything approximate, sampled, interval-attributed, or a time correlation (for example, late
    frames clustering in minutes when a screen opened). The text says what would confirm it.
- **Findings:** at most 3 on Overview, ranked by user-visible time lost (`visits × excess over threshold`).
- **Comparability** (ported from #142 mismatch warnings): same package, same device model and API level,
  emulator vs physical, renderer, SDK version and options, app build type, network type. Sessions that differ
  are shown as "Not comparable" with the reason, never silently compared.
- **Comparison:** per screen, `Δmedian` time-to-ready. "No real change" when `|Δ| < max(100 ms, 10 %)`; "Not
  enough data" when either side has fewer than 3 visits. Deadbands ported from #142.
  - App start (decided after the PR #167 device E2E): **one source per session.** A session with any SDK startup row
    is measured by the SDK alone; its adb rows are ignored. A session without one is measured by its adb rows (one
    per launch, see Data model). The SDK and adb time a launch on different clocks, so Reports never matches an SDK
    row with an adb row or mixes them in one figure; matching them per launch was tried and dropped, as every timing
    rule either merged separate launches or split one. Limitations: in an SDK session, a launch the SDK did not
    report (e.g. before the SDK started) is not counted; in an adb session on a device clock not calibrated to
    milliseconds, the Profiler's association cannot pair an `am start` result with its `Displayed` line, so such a
    launch counts twice (an `am start`-only launch still counts once). Compare judges the median TTID of each launch
    type by the same two rules as screens, counting launches with a TTID, instead of #142's latency deadband (5 ms /
    25 ms / 5 %), because startup timings vary between launches far more than that; when both sides have enough
    launches but one session is measured by the SDK and the other by adb, app start is "Not comparable" (different
    measurement source).

> **Amended (2026-12-17):** R12 (`#170`) updates statuses ("Sometimes slow"), finding ranking (total extra wait),
> comparison causes (same direction only, with opposite steps returned separately), late-frame comparison sample
> minimums (at least 1,000 frames per side), breakdown fields (average visit, unexplained time, and step order),
> and plain comparison wording; see
> [Amendment 2026-12-17: Console UI and analysis updates](#amendment-2026-12-17-console-ui-and-analysis-updates).

## Server

- `server/src/reports/sessionRecorder.ts`: subscribes to the existing stores (`ScreenVisitStore`, `SpanStore`,
  `appStartups`, frame/CPU/memory streams) and appends records. Runs whenever a profiling session runs (on by
  default; a setting can turn it off). Marks `interrupted` sessions on next server start.
- `server/src/session/appMetadata.ts`: `versionName`, `versionCode`, `debuggable` from `dumpsys package`;
  network type from `dumpsys connectivity`. No Android SDK change.
- `server/src/reports/sessionStore.ts`: list, read, rename, keep/unkeep, delete, export (single JSON), import
  (validated). Atomic writes and the mutation header (`X-Lionscope-Report: 1`) ported from #143.
- `server/src/http/reports.ts`: `GET /api/reports/sessions`, `GET /api/reports/sessions/:id`,
  `GET /api/reports/sessions/:id/visits/:visitId/detail`, `PATCH`, `DELETE`, `POST /export`, `POST /import`.
  Loopback only, like the rest of the API. Serves `/reports` → `reports.html`.
- MCP and CLI tools (`list_sessions`, `get_session_report`, `compare_sessions`) are future work; the analysis
  layer is shaped so they are thin wrappers.

## Dashboard

> **Superseded in part (2026-12-17):** The plain-CSS `--r-*` kit, Grafana/Kibana-style multi-card layout, and
> `FlameCanvas` flame graph below are superseded by the 2026-12-17 Console UI amendment (epic `#177`, issues
> `#168`–`#176`). The separate Vite entry, shareable URL state, Profiler ↔ Reports links, canvas time-series
> rendering, and honest empty/partial states remain. See
> [Amendment 2026-12-17: Console UI and analysis updates](#amendment-2026-12-17-console-ui-and-analysis-updates).

- **Separate entry:** `dashboard/reports.html` + `dashboard/src/reports/main.tsx` as a second Vite input. The
  Profiler bundle does not grow; Reports does not load Profiler state. The Profiler top bar gets a "Reports"
  link; Reports links back to the live Profiler.
- **Routing inside Reports:** `?menu=overview|screens|sessions|compare&session=&screen=&before=&after=`, so
  every view is shareable and survives reload.
- **Components:** headless pieces only:
  - Base UI for tabs, disclosure, select, popover, and tooltip (wrapped in its CSP provider, as #144 does)
  - TanStack Table for sorting and filtering
  - `lucide` for icons
  - `uPlot` (already a dependency) for time charts
  - `FlameCanvas` ported from #144 for the flame graph
  - Plain SVG/CSS for the bar gauge, sparklines, waterfall, and threshold bands
- **Own kit** in `src/reports/ui/`: `Panel`, `StatTile`, `BarGauge`, `ThresholdBand`, `EvidenceChip`,
  `DataTable`, `VariableBar`, `TimeRangePicker`, `Waterfall`, `Sparkline`.
- **Styling:** plain CSS files next to components, as on `main` (no CSS modules). Reports tokens live in
  `src/reports/styles/tokens.css` and reuse the shared spacing/type scale from `src/styles/tokens.css`. The
  palette is new, built for dark and light.
- **Theme:** dark and light are both designed on purpose and follow the OS like the Profiler. A light-theme
  mockup is shown for approval before the UI PRs start.
- **Pages:**
  - Overview: in-short headline, 5 stat tiles, visits-over-time scatter with threshold bands, slowest-first bar
    gauge, findings, late frames per minute with screen annotations.
  - Screens: table with sparkline per visit, selected-screen tiles, "Where the time went" waterfall (waiting
    path vs parallel), MEASURED / SUSPECTED / advice panels, Show details (TTID/TTFD, flame graph, span table).
  - Sessions: list with app version, device, duration, comparable badge; keep, rename, delete, export, import.
  - Compare: before/after picker, comparability banner, delta tiles, per-screen comparison table,
    why-it-changed panels.
- **Empty and partial states:** "Not available yet" for missing metrics, "Not enough data" for small samples,
  "Not comparable" with the reason. Never invent numbers.

## What happens to #141–#146 and issues #134–#140

| PR             | Fate                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| #141 schema    | Close. Port the privacy redaction helpers and the bounds/validator approach into `RecordedSessionV1`. |
| #142 diff      | Close. Port the mismatch-warning rules and deadbands into the analysis layer.                         |
| #143 store/API | Close. Port atomic writes, the mutation header, and the import validator into the new session store.  |
| #144 flame     | Close. Port `FlameCanvas`, `flameGraph.ts` layouts, and the Base UI CSP wrapper.                      |
| #145 / #146 UI | Close. Replaced by the new page.                                                                      |

Each closing comment links epic #147. Ports keep a `Co-authored-by` or a note in the PR body naming the source
PR. Epic #134 and issues #135–#140 close as superseded. [ADR 0002](0002-organize-navigation-by-debugging-workflow.md)
gets a one-line amendment: Reports is a separate page at `/reports`, not a workspace in the Profiler view
switch. [GLOSSARY.md](../../GLOSSARY.md) gets Recorded session, MEASURED, SUSPECTED, and Comparable.

## Delivery plan

Each PR corresponds to one issue under epic #147:

| #   | Issue | PR                                                                                                                                                                                          | Depends on                             |
| --- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| R0  | #148  | docs: ADR 0006, ADR 0002 amendment, glossary                                                                                                                                                | —                                      |
| R1  | #149  | protocol: `RecordedSessionV1` types, bounds, validator, privacy redaction                                                                                                                   | R0 (#148)                              |
| R2  | #150  | protocol: analysis (per-screen stats, status, findings, MEASURED/SUSPECTED, comparability, comparison)                                                                                      | R1 (#149)                              |
| R3  | #151  | server: app metadata probe (reuses `isDebuggablePackage` in `server/src/device/inspectLinks.ts` for `debuggable` from `dumpsys package`) + session recorder + bounds + interrupted recovery | R1 (#149)                              |
| R4  | #152  | server: session store + `/api/reports/*` + `/reports` route + detail capture                                                                                                                | R3 (#151)                              |
| R5  | #153  | dashboard: Reports entry, shell (sidebar, header, variable bar), tokens dark + light, UI kit                                                                                                | R0 (#148), light-theme mockup approved |
| R6  | #154  | dashboard: Overview                                                                                                                                                                         | R2 (#150), R4 (#152), R5 (#153)        |
| R7  | #155  | dashboard: Screens + Show details (flame port)                                                                                                                                              | R6 (#154)                              |
| R8  | #156  | dashboard: Sessions + Compare                                                                                                                                                               | R6 (#154)                              |
| R9  | #157  | docs + polish: `docs/features/reports.md`, Profiler link, Playwright widths, CHANGELOG                                                                                                      | R7 (#155), R8 (#156)                   |

R2 ∥ R3 and R7 ∥ R8 can run in parallel. Implementation by Antigravity workers, review by a separate Claude
worker, at most 2 fix rounds before it comes back to the owner. Release #91 (Timeline 21) is held until Reports
(#147) ships.

> **Status (2026-12-17):** R0–R9 (`#148`–`#157`) were implemented in PRs `#158`–`#167`. Before Reports ships,
> the redesign stack R10–R18 (`#168`–`#176`, epic `#177`) stacks on `#167` so both stacks merge together in order
> once approved; release `#91` stays on hold. See
> [Redesign delivery plan (epic #177)](#redesign-delivery-plan-epic-177).

## Verification

- Every PR: `npm run typecheck`, `lint`, `format:check`, `docs:check`, `npm test` run directly with real exit
  codes and the head SHA; `npm run build:cli` for PRs that touch protocol + server + dashboard.
- R1/R2: fixture tests for bounds, redaction, every status edge (0.99 s / 1.0 s / 1.5 s / 1.51 s), MEASURED vs
  SUSPECTED labelling, and each "Not comparable" reason; median/p90 on even and odd counts.
- R3/R4: recorder tests with fake stores (a 30-minute session keeps all visits; a crash mid-write leaves a
  readable file; the store evicts only unkept sessions); API tests for loopback, the mutation header, and import
  validation.
- UI PRs: Playwright at 320 / 430 / 768 / 1440 px in both themes; before/after screenshots in the PR; keyboard
  path through all four menus; AA contrast check on status colours.
- End-to-end before release: record two sessions on a personal demo app (not a work app) on an emulator, compare
  them, and check every number on screen against the recorded file.

> **Amended (2026-12-17):** Redesign UI PRs test Reports at `320 / 390 / 768 / 1024 / 1440 px` (`390 px` replaces
> `430 px` for Reports only); see [Redesign delivery plan (epic #177)](#redesign-delivery-plan-epic-177).

## Risks

- **Recorder overhead during profiling.** Mitigation: append on visit close and every 10 s only; measure server
  CPU with and without the recorder in R3.
- **Disk growth.** Bounded per session and per store ([Data model](#data-model)); Sessions shows total size.
- **Privacy of recorded files.** Local only, redacted at write time; export says what is inside.
- **Time-to-ready is only as good as the app's instrumentation.** Screens without a ready signal show "Not
  available yet" rather than a guessed number.
- **CSP.** Base UI style injection must stay off; covered by a test that loads `/reports` with the production
  headers.

## Amendment 2026-12-17: Console UI and analysis updates

Tracked under epic #177 (issues #168–#176), redesigning Reports before it ships for the first time. The original
stack (PRs #158–#167, epic #147) and this redesign stack (#168–#176) stay stacked and merge together in order once
the redesign is complete and the owner approves. Release #91 (Timeline 21) stays on hold until then.

### Owner decisions (2026-12-17)

1. **`shadcn/ui` on Base UI with Tailwind CSS (Reports entry only):** reverses the 2026-12-11 "no full UI kit" and
   "no Tailwind" choice. Exact package versions are chosen in R11 (#169); the rule is static build-time CSS
   compatible with `style-src 'self'` and component source owned in this repository (see
   [DESIGN.md](../../DESIGN.md) for primitive and CSP rules). The Profiler entry, stylesheets, and bundle remain
   untouched; the Profiler may adopt the same framework later.
2. **Console direction with Neutral dark palette and light theme:** one raised panel per page, strong colour only
   for problems and links, separate token roles for interaction, status, and data, and status shown by shape and
   word. Full token values, density, status vocabulary, time format, and component rules live in
   [DESIGN.md](../../DESIGN.md).
3. **Visit waterfall and Time per function replacing the flame graph (R15, #173):** one virtualised multi-thread
   waterfall (one row per step) plus a collapsible **Time per function** table replace `FlameCanvas` and the separate
   span table in Show details.
4. **Analysis updates in `protocol/` (R12, #170) and optional imported marker (R16, #174):**
   - New **Sometimes slow** status (typical visit `<= 1.5 s`, at least one visit `> 1.5 s`); existing limits stay.
   - Rank Overview findings by the **total extra wait across every visit**, not only the typical visit.
   - Offer a waiting-path step as a comparison **cause** only when it moved in the same direction as the screen;
     return opposite-direction steps separately.
   - Judge late-frame comparisons only when **each side has at least 1,000 frames** (otherwise **Not enough data**).
   - Return the **average visit**, the **time with no recorded step**, and the **step order** where a kept detail
     visit shows it.
   - Plain comparison sentences naming the main changed screen (with "probably" when times are estimates) and the
     unified Reports time format live in `protocol/` (the dashboard only renders them); audit every consumer across
     server, CLI, and agent tools.
   - Store an optional **imported** marker (whether and when a session was imported) in R16 (#174) while keeping older
     recordings and exports compatible; never auto-pick an imported copy as default "before" in R17 (#175).
5. **Merge and release order:** `#158`–`#167` and `#168`–`#176` merge together in order after review and owner
   sign-off; release `#91` remains on hold.

**What stays unchanged:** incremental JSONL recording, session and store bounds, privacy/redaction rules, loopback
`/api/reports/*` API and mutation header, separate Vite entry (`dashboard/reports.html`), URL state compatibility,
Profiler ↔ Reports navigation links, and canvas rendering for Overview's visits/late-frames timeline (to be tested
with 10,000 visits in R13, #171).

### Why

- **Component framework:** Reports already depended on Base UI, TanStack Table, and `lucide-react`, so `shadcn/ui`
  on Base UI adds a consistent styling and composition layer over existing primitives rather than an opaque suite like
  MUI or Ant. Tailwind compiles to static CSS fitting `style-src 'self'`, and keeping component source in-repo
  preserves auditability (see [DESIGN.md](../../DESIGN.md) for CSP rules). Isolating the change to Reports validates
  the stack without risking the Profiler bundle.
- **Console layout and Neutral palette:** the earlier Grafana-style multi-card grid filled pages with borders, stat
  boxes, and saturated "OK" badges that competed with real slowdowns. One raised panel on a hue-free Neutral surface
  keeps focus on problems and links while separating interaction, status, and neutral data roles. Moving page-specific
  controls into page headers removes duplicate global controls on Sessions and Compare.
- **Visit waterfall and Time per function:** flame graphs lose cross-thread wall-clock order, obscure accumulated
  overhead from repeated short calls, and force keyboard users into a separate span table. One virtualised waterfall
  preserves timeline alignment, nesting, and ARIA tree keyboard navigation, while Time per function surfaces repeated
  short calls and links back to their steps.
- **Analysis and metadata fixes:** comparing the approved prototype against `protocol/src/reports/analysis/` surfaced
  gaps where screens with slow outliers read "OK" and ranked at zero extra wait, `buildScreenWhyChanged` mixed
  offsetting steps into causes, tiny frame counts (for example 140 frames) were judged like full sessions, imported
  copies shared their original's start time and could be picked arbitrarily as default "before", and aggregate
  headlines hid which screen drove the change and whether times were estimated.

### What this replaces

- Plain-CSS `--r-*` tokens (`dashboard/src/reports/styles/tokens.css`) and bespoke kit (`Panel`, `StatTile`,
  `BarGauge`, `ThresholdBand`, `EvidenceChip`, `DataTable`, `VariableBar`, `TimeRangePicker`, `Waterfall`,
  `Sparkline`), removed in R18 (#176).
- Multi-card Grafana/Kibana layout, Overview 5-tile strip, and global session header on Sessions and Compare.
- `FlameCanvas` and `flameGraph.ts` plus the separate span table in Show details, removed in R15 (#173).
- Median-only finding ranking, mixed-direction causes, unfloored late-frame comparisons, and generic multi-screen
  Compare headlines (R12, #170).
- Mixed `ms`/`s` display formatting in Reports, replaced by `protocol/`'s single Reports format (R12, #170).

### Costs and trade-offs

- **Two styling systems in `dashboard/`** (plain CSS in Profiler vs Tailwind + `shadcn/ui` in Reports) until Profiler
  migrates; mitigated by keeping Tailwind scoped to Reports and tracking both bundle sizes in R11 (#169) and R18
  (#176).
- **Temporary dual-kit coexistence (R11–R17)** while unredesigned pages keep working inside the new shell, cleaned up
  in R18 (#176).
- **In-repo primitive maintenance and CSP discipline:** locally adapted primitives must maintain CSP compliance under
  production headers (rules in [DESIGN.md](../../DESIGN.md)).
- **Virtualised waterfall and canvas timeline scale:** `VisitWaterfall` must stay responsive with inline step facts and
  ARIA tree semantics at the 1,500-step limit (R15, #173), and Overview's timeline chart stays on canvas and is
  tested at 10,000 visits (R13, #171).
- **Cross-package analysis impact and production states:** R12 (#170) requires auditing all readers of changed analysis
  text and formatters while keeping older recordings readable; R16 (#174) and R17 (#175) add production failure
  notices, a visible "Recorder off" state, deleted-session links, and broader checks beyond the prototype's Chromium
  pass.
- **Delivery cost:** nine stacked PRs (R10–R18, #168–#176) before Reports merges and release #91 resumes.

### Redesign delivery plan (epic #177)

| #   | Issue | PR                                                                                                                                                                                             | Depends on          |
| --- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| R10 | #168  | docs: ADR 0006 amendment and `DESIGN.md` for the Reports redesign                                                                                                                              | #167                |
| R11 | #169  | dashboard: component framework (`shadcn/ui` on Base UI, Tailwind), tokens, primitives, and Console shell (Reports entry only; unredesigned pages keep working)                                 | #167                |
| R12 | #170  | protocol: analysis updates ("Sometimes slow", total extra-wait finding ranking, same-direction causes + offsets, 1,000-frame minimum, average/unexplained/order, plain sentences, time format) | #167                |
| R13 | #171  | dashboard: Reports Overview redesign (slowest screen first, canvas visits + late-frames chart tested with 10,000 visits, screen ranking, findings)                                             | R11 (#169), #170    |
| R14 | #172  | dashboard: Reports Screens redesign (sortable/searchable screen table, selected screen detail with unexplained time, Measured/Suspected apart, advice)                                         | R11 (#169), #170    |
| R15 | #173  | dashboard: virtualised visit waterfall and Time per function in Show details (1,500-step browser test; remove old flame graph code)                                                            | R11 (#169), #170    |
| R16 | #174  | dashboard + server: Reports Sessions redesign, storage use / next-to-remove / recorder-off, and optional imported marker with backward-compatible export/import                                | R11 (#169)          |
| R17 | #175  | dashboard: Reports Compare redesign (pickers/swap, single-answer outcomes, never default-picking imported copy, deleted-session link handling)                                                 | R11 (#169), #170    |
| R18 | #176  | dashboard + docs: remove old Reports kit/styles/unused deps with before/after bundle sizes, update `docs/features/reports.md`, screenshots, glossary, CHANGELOG, and E2E check                 | R13–R17 (#171–#175) |

R10 ∥ R11 ∥ R12 run in parallel, then R13 ∥ R14 ∥ R15 ∥ R16 ∥ R17, with R18 last. Redesign UI PRs add `npm run test:ui`
verification across `320 / 390 / 768 / 1024 / 1440 px` (`320 px` stays supported; `390 px` replaces `430 px` for Reports
only) in both dark and light themes: keyboard traversal with visible focus, WCAG AA contrast, zero horizontal page
overflow, zero CSP violations and zero `<style>` elements under production CSP, and before/after synthetic screenshots.

## Amendment 2026-12-21 — visual Reports v2

R20 (#191) supersedes the sidebar, narrative summaries, neutral series colours and inline visit expansion
from the Console amendment. The [design contract](../../DESIGN.md) specifies horizontal navigation,
four overview metrics, aligned plots, category bars, a separate visit waterfall with a selected-step panel,
session meters and paired comparison bars. Short disclosures retain measurement context and caveats.
A shareable `details=1` flag on Screens leaves old links valid.

Retain the separate Vite entry, static CSS, Base UI CSP provider, loopback API, data bounds and protocol
analysis. R19 startup, merged late-frame and read-resolved detail semantics still apply. The sessions list
does not contain slow-visit counts. Sessions therefore reads additional recordings sequentially, caches only
counts for the current listing and cancels pending work on navigation. This costs extra local reads while
keeping existing recordings and server versions compatible.

## Future work

Editable thresholds; MCP/CLI tools over the analysis layer (`list_sessions`, `get_session_report`,
`compare_sessions`); static HTML export of one session; trends across many sessions (per-screen history chart);
Perfetto trace linking from Show details.
