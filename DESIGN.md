# Lionscope dashboard design contract

Lionscope is a compact debugging workbench. Data, the selected app and the consequences of an action stay
visible together. Keep the approved instrument-panel direction: graphite surfaces, thin separators, IBM Plex
Sans for controls and prose, IBM Plex Mono for identifiers and exact values. ENERGY 1 / RHYTHM 1 / MOTION 1.

Read this before changing dashboard layout, controls, typography, themes or responsive behavior. Existing
components and [tokens](dashboard/src/styles/tokens.css) are the implementation reference. Deliberate changes
to these contracts need an updated rule and a reason in the same scope as their implementation and checks.

## Workflow

1. Identify the affected components and their available panel widths, including the device mirror.
2. Reuse an existing control and token before adding a variant. Record the purpose of a new variant.
3. Check the relevant states in a real browser and run the layout regressions documented in
   [Development](docs/development.md). Unit tests cover state and data; browser checks cover rendered geometry.
4. Report the checked states, viewports and outcomes. Update the relevant fixtures when a behavior changes.

## Density and type

These metrics describe the approved Storage workbench; they are not global replacements for every existing
control. Preserve other components' documented metrics until deliberately changing them.

| Element                              | Mouse layout                      | Narrow window or coarse pointer             | Purpose                                           |
| ------------------------------------ | --------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| Shared primary buttons               | 30 px baseline                    | 44 px for touched action controls           | Compact desktop actions with usable touch targets |
| Storage row draft input              | 30 px                             | 44 px, 16 px input text                     | A single-line field stays a single-line field     |
| Storage Query tabs                   | 32 px                             | 44 px                                       | Clear local navigation without oversized chrome   |
| Query select/buttons and source rows | 30 px                             | 44 px                                       | Consistent control density within Storage         |
| Query editor                         | 120 px initial minimum; resizable | Same minimum; 16 px input text below 640 px | Give results room while allowing longer SQL       |
| Query result cells                   | 4 px block / 8 px inline padding  | Same compact read-only grid                 | Keep more rows visible                            |
| Table inspector rows                 | Existing 32 px baseline           | Preserve its selection/editor workflow      | Separate browsing density from input sizing       |

Touch-sized Storage controls apply below 640 px or when `any-pointer: coarse` matches, including wide touch
devices. New interactive controls need explicit desktop and touch sizing. Read-only data cells need not grow
to the same size as buttons. Keep existing body/meta type sizes; do not shrink text to hide overflow.

Spacing uses `--space-1` through `--space-6`: 4, 8, 12, 16, 24 and 32 px. Use 4/8 px for dense controls and
data rows, 12/16 px for panel boundaries and 24/32 px for larger structural separation. Keep input, label and
supporting text grouped; reserve larger gaps for a change in hierarchy.

## Shared controls and editors

- Use [Select](dashboard/src/components/ui/Select.tsx) for a native select with a dashboard chevron. Keep its
  keyboard/menu behavior, 10 px trailing chevron inset and at least 28 px trailing text space. The wrapper and
  select must share a width so the arrow stays attached to the field, including for long selected values.
- Label editable values visibly and keep the full accessible name. Reuse existing button and focus styles.
- Declare flex axes and sizing together. A width-oriented flex basis must not become an input height when a
  form changes to a column. Row draft inputs opt out of flex growth and use the field's available width.
- Keep Apply/Discard reachable while the field area scrolls. Editing several columns must not expand the
  editor into a series of large blank fields. Exact values and conditional editing retain their existing
  [Storage contract](docs/features/storage.md#editing).

## Data hierarchy and long content

- Separate Preferences and Databases into labeled groups. Nest table rows under their database using
  indentation and a connecting rule; use the existing file/database/table icons to distinguish source types.
- Give source entries their own row and separator. Source names stay on one line with ellipsis; full names
  remain in accessible names and native tooltips. A long filename must not merge visually with the next item.
- Selected sources have an explicit current state. Read-only sources remain browsable and expose an explicit
  read-only description; a lock alone is not the entire explanation.
- Result grids scroll internally. The page itself must fit its viewport. Keep table headers, data and
  pagination aligned; allow the result area to use the remaining workbench height.

## Panels and responsive behavior

Size a component against the space it actually receives. A wide window can still contain a narrow panel
because navigation, the emulator and a row editor are visible together.

- StatStrip reflows by its container width: six columns above 760 px, three from 421 through 760 px and two at
  420 px or below. Values and warning flags stay inside their metric. Warning text may wrap; it must not paint
  into the next metric or neighboring panel.
- Preserve Storage's source/grid/editor hierarchy on wide layouts. Below the existing 1200 px breakpoint,
  the editor is a sheet; below 640 px, sources stack above the data. Scroll the source list and field body
  independently without covering the action footer.
- Network and Storage start with the emulator shown and retain independent hide/show choices for the page.
  On narrow windows the device is a closable overlay. Preserve the behavior in
  [ADR 0002](docs/adr/0002-organize-navigation-by-debugging-workflow.md#navigation-and-context).
- Network detail actions wrap and move below the request title when their container is 520 px or narrower.
  Copy cURL reuses the shared copy control, with a visible, accessible reason when unavailable; action targets
  are at least 44 px below 640 px or with a coarse pointer.
- Keep empty, loading, error, disabled and success states readable at the same panel widths as populated data.
- Permissions live in one top-bar action, with four labeled switches in a native modal dialog. Keep it within
  the viewport with internal scrolling. Show server-confirmed state, pending/offline/error feedback and the
  Storage read/write dependency; Escape closes and returns focus. Permission changes do not add workspace tabs.
- A plain **Reports** link (`href="/reports"`, the `.btn` look of Permissions, just before it in the tab order) opens
  the separate Reports page; it is a link, not a workspace, and the Profiler imports nothing from Reports for it.
  Touch-sized (`44 px`) below 640 px or with a coarse pointer. On phones it joins the brand row, and what no longer
  fits wraps by available width: at 320 px Permissions moves beside the connection status, at 430 px Permissions stays
  beside Reports and only the connection status moves down (about 25 px more header height at both widths).
- Profiler's **Screens** tab opens on **Visits** when protocol 16 visit data exists (with **By screen** one click
  away) and keeps the Visit Summary inside the side panel alongside live charts. Drilling into **Open Span
  Timeline** activates a reversible focus view (`data-focus="timeline"`) across Profiler's centre column so
  multi-thread Gantt swimlanes and a synchronized span table have horizontal width beside the Span/Summary
  inspector; `← Live charts` or `Escape` restores the live charts and focus without stopping the session. Below
  `1024 px` the timeline and inspector stack vertically; touch and narrow viewports use `44 px` targets.
- When an overlapping Perfetto capture exists, compact system-trace strips render directly above the `main`
  swimlane on the same ruler (FrameTimeline app/SF jank on API 31+, segmented CPU frames with a FrameMetrics note
  on API 29–30, ART GC pills with a non-red pause tick, and a Main thread state ribbon), with roving-tabindex
  keyboard access (`ArrowLeft`/`ArrowRight`/`Home`/`End`), per-strip `partial` badges when a section hits its
  query limit, and an inline live detail bar. Both the Visit Summary Perfetto card and the timeline header
  expose **Export `.pftrace`** paired with a visible unfiltered other-process notice linked via
  `aria-describedby`, using a `HEAD` availability check for `Exporting…` (`aria-busy`) loading state and
  `role="alert"` error feedback without buffering trace bytes in JS memory. Visit Summary also adds the Main
  thread state breakdown, GC table, and API 29–30 slow CPU frame phases. Approximate or truncated findings use
  dashed card borders, `~` prefixed italic values, and explicit badges (`Wall-clock approx`, `Truncated`,
  `Lower bound`). Without a trace, strips stay hidden and Visit Summary shows one quiet **System trace ·
  Optional** card on API 29+ (with Capture/Stop) or **System trace · Unavailable** on API 28 and below (capture
  and export hidden).
- **Reports standalone page (`/reports`, ADR 0006):** uses a separate Vite entry (`dashboard/reports.html` +
  `dashboard/src/reports/main.tsx`) and `--r-*` tokens (`dashboard/src/reports/styles/tokens.css`) reusing the
  shared spacing/type scale so the Profiler entry does not load Reports components. Below `860 px` the sidebar
  stacks above `<main>` as a compact grid with `44 px` touch targets below `640 px` or on coarse pointers;
  `DataTable` scrolls horizontally inside its `.r-table-scroll` region; and `Waterfall` and `BarGauge` use
  container queries to stack labels and durations cleanly above full-width tracks at `430 px` and `320 px` with
  zero horizontal page overflow. The sidebar footer's **Live Profiler** link goes back to `/` (`44 px` on phones
  and coarse pointers).
- **Reports Overview (`/reports?menu=overview`, R6):** renders only R2 `analyzeRecordedSession` and
  `compareRecordedSessions` output without UI-computed verdicts: an "In short" headline panel with
  `MEASURED` / `SUSPECTED` legend, a 5-tile metric grid (`repeat(auto-fit, minmax(min(200px, 100%), 1fr))`) with
  sparklines, a `uPlot` visits-over-time scatter plot with `--r-zone-*`/`--r-threshold-*` cutoff bands and live
  hover readout, a 2-column grid pairing the slowest-first `BarGauge` (linking directly to `?menu=screens&screen=`)
  with up to 3 `Findings` (`MEASURED`/`SUSPECTED` chips + `Open in Screens`), a `uPlot` `Late frames per minute`
  bar chart with `--r-marker` screen-open annotations labelled `SUSPECTED`, expandable semantic data-table
  disclosures below each chart, a comparison strip linking to `?menu=compare&before=&after=` only when a
  comparable earlier session exists, and honest recording-in-progress, `Not available yet`, `Not enough data`,
  and empty-store states. All interactive gauge/finding links maintain `44 px` touch targets below `640 px` or on
  coarse pointers.
- **Reports Screens (`/reports?menu=screens`, R7):** renders only R2 `analyzeRecordedSession` output and R4 visit
  detail: a sortable `DataTable` (screen or action, median, slowest, visits, status chip, per-visit `Sparkline`
  coloured by each visit's R2 status, up to 24 bars, keeping the slowest and fastest visit and saying how many are
  shown when it samples (or that no visit has a time to ready, without promising extremes), biggest time cost) that scrolls inside its panel on phones, under a summary that gives verdict counts only for
  screens with a time to ready, counts the rest separately and gives no status when none has one; the selected row
  lives in `?screen=` and survives reload, with an unknown key falling back to the slowest screen and a notice. Screens analyses the whole session, so the header time-range picker is disabled there and reads Whole session (with the reason in its label and tooltip) while Overview keeps its own choice. Below
  it: median/slowest/fastest/biggest-step tiles, a `Waterfall` of R2 average-per-visit waiting categories laid back to
  back (largest first, with a note that the order within a visit is not recorded) plus hatched work off the waiting path and a
  path-sum line (rows, ruler and addends share one 10 ms rounding rule; the waterfall runs in `aggregate` timing so
  assistive text never announces invented start times), `MEASURED` / dashed `SUSPECTED · NOT PROVEN` (with "What would confirm it") / advice panels, and a
  **Show details** disclosure that loads `GET /api/reports/sessions/:id/visits/:visitId/detail` only when opened:
  TTID/TTFD/main-thread-blocked/late-frame tiles (TTFD only for a reported fully drawn measurement; an estimated time to ready gets its own tile), a typical/slowest visit picker, a thread picker, Time order and
  Left-heavy flame graphs (`FlameCanvas` and `flameGraph.ts`, ported from closed PR #144) drawn on a device-pixel-ratio
  canvas in `--r-flame-hot` / `--r-flame-main` / `--r-flame-other` with `--r-flame-text` labels (zoom parents stay opaque and carry a dashed inner outline rather than fading, so fills and labels keep their AA contrast), and a filterable span
  table that is the keyboard and screen-reader path (selecting a span highlights its frame and switches thread).
  Span evidence and each span's waiting time come from R2 `classifyDetailSpan`, which shares `splitSpanSelfTimeByReadiness` with the recorder breakdown; the span table keeps raw duration, own time and waiting time in separate columns, and spans after ready or without a ready time read "Off the waiting path" or "Unknown". Table row and sort buttons are `44 px` below `640 px` or
  on coarse pointers. Screens without time to ready, single-visit screens, and visits without kept details say so in
  plain English.
- **Reports Sessions (`/reports?menu=sessions`, R8):** renders R4 listings and R2 analysis only. The session table
  (session and start time, status chip, `Kept` flag, app version, build, device, length, size, and an R2
  comparability badge against the selected session with every reason in visible text) scrolls inside its panel below
  `1100 px`; the selected row lives in `?session=`. Under it: the R2 headline, four tiles, the three slowest screens as
  a `BarGauge` linking to Screens, and an action row (Open its overview, Compare with the previous comparable session,
  Keep/Unkeep with `aria-pressed`, Rename, Export, Delete). Delete opens an in-page `alertdialog` with focus on
  Cancel; Escape or Cancel closes it and returns focus to Delete, and after a delete focus moves to the outcome notice.
  A confirmed delete leaves the listing at once and selects the next session, or clears `?session=` (and a matching
  `before`/`after`) and shows the no-sessions state when it was the last one. When the delete makes Compare fall back
  to another after session, a `before` equal to it is dropped so the default before applies instead of one session on
  both sides; a same-session pair the user picked still shows "Pick two different sessions". A delete that completes
  after the user picked another session only removes the deleted id; it never overrides the newer selection.
  Rename is an inline labelled field; Escape returns focus to Rename. The session still recording keeps
  Keep/Rename/Delete `aria-disabled` with a visible reason. `r-ctl--danger` reuses the verified `--r-chip-slow-*`
  pair. Import is a visible button driving a hidden file input; every refusal is a `role="alert"` sentence. Action
  buttons are `44 px` below `640 px` or on coarse pointers.
- **Reports Compare (`/reports?menu=compare`, R8):** renders R2 `compareRecordedSessions` output only. Before/After
  pickers and a Swap button write `?before=&after=`. One effective after session drives the page, the header picker,
  the variable bar and Export: picking a session in the header on Compare makes it the after session, a link whose
  `session` disagrees with its `after` is normalized to the after session, and picking a session elsewhere drops an
  older `after` so Compare then compares the new selection. The pair header shows both sessions and the comparability
  banner. "Not comparable" uses an `alert` banner listing every
  R2 reason and notice and shows no tiles, per-screen verdicts or drivers. When comparable: delta tiles in a group named
  "Comparison highlights" (R2 order, not ranked by size), a per-screen
  `DataTable` (before bars hatched with `--r-hatch-*`, after bars `--r-series`, widths as SVG percentages so no inline
  styles are needed, Change in `--r-delta-*` only for an R2 verdict, `—` otherwise), a `MEASURED` panel and a dashed
  `SUSPECTED · NOT PROVEN` panel, a note on sessions not offered as a fair before, and a Show details technical table.
  Tables scroll inside their panels; the page never scrolls sideways at 320 px.

## Themes and interaction

Use the existing light/dark surface, text and semantic tokens. Brand marks and selected navigation use the
brand color; performance and errors use their semantic colors. New text pairings need measured contrast of
at least 4.5:1 for ordinary text. Existing verified colors do not need a second palette. Perfetto thread-state
segments reserve `--critical` red strictly for jank and errors; IO wait uses the non-red cerulean-teal token
`--viz-thread-io` (`#0c6e8c` light / `#4cc3e0` dark, >= 5.2:1 on panel surfaces) paired with a diagonal hatch
pattern and an explicit `IO wait` label so colour is never the only cue.

Retain native semantics, visible focus, pointer/disabled affordances and keyboard activation. Overlays close
with Escape and restore a useful focus target. New motion must serve state feedback and respect reduced
motion. A visually complete component includes its working actions and failure states.

For `/reports`, `tokens.css` follows OS color preference by default and supports manual **System / Light / Dark**
switching via `:root[data-theme]` (persisting manual overrides in `localStorage` under `lionscope.reports.theme`
and syncing `<meta name="theme-color">`), keeping all verified text pairs at `>= 4.5:1` and graphical/threshold/hatch/flame
pairs at `>= 3.0:1` WCAG AA (including raised dark `--r-flame-*`, `--r-threshold-*`, `--r-hatch-b`, and
`--r-suspected-border` tokens plus light `--r-status-mid-bar` `#b87500` golden ochre for small sparkline and gauge
bars while `--r-status-mid` `#9a6400` preserves text contrast). Base UI primitives run inside
`<CSPProvider disableStyleElements>` so `style-src 'self'` remains unbroken.

## Browser acceptance cases

For changes to the components below, keep the matching browser checks meaningful:

- **Row editor:** multiple drafts at once, including an integer/primary key and text; correct field height,
  contained input width, Apply/Discard, a scrolling field area and a reachable footer.
- **Query select:** a long database name, inset chevron, reserved text space, native keyboard selection and
  both compact/touch densities.
- **Source list:** multiple long preference names, database/table nesting, separate row bounds, full titles,
  current selection and a read-only explanation.
- **StatStrip:** warning flags and values contained at narrow panel widths while the viewport stays wide;
  include 240, 320, 430, 680 and 800 px panels.
- **Device mirror:** initially shown in Storage/Network, independently hideable, with a closable narrow overlay.
- **Permissions:** top-bar fit, four switches, live dependency updates, failure without optimistic state,
  keyboard opening/closing and focus restoration. Cover the full app header at each existing viewport.
- **Screen Summary & Timeline:** Visits default on v16 data with By screen toggle, Visit Summary with notices,
  Wide Span Timeline with thread swimlanes, dashed background spans, keyset paging (`Load next 100`), Span
  Inspector with HTTP detail and Open in Network actions, Escape unwind, empty state without overflow, and
  Perfetto overlays across API 31+ (FrameTimeline, GC, Main state with non-red IO wait), API 29–30 (CPU frames
  and FrameMetrics note), no-trace optional card, API 28 SDK-only card (capture/export hidden), approximate/
  truncated styling, and Export `.pftrace`.
- **Profiler ↔ Reports links:** the top-bar Reports link and the Reports sidebar's Live Profiler link at every
  viewport: inside the viewport, not overlapping the brand, Permissions or server link, touch-sized where required,
  keyboard-reachable and opening their page with Enter.
- **Reports shell & UI kit:** standalone shell at 320, 430, 768, and 1440 px in light and dark themes with zero
  horizontal overflow, manual System/Light/Dark override, `?menu=&session=&screen=&before=&after=` reload survival,
  explicit unknown-session recovery, single-line aligned Select options, `Tab` traversal across header/menus/disclosure,
  internal table scrolling, accessible figure/list `Waterfall` with scale-independent hatch and non-overlapping
  labels, and built `/reports` verification under production `CONTENT_SECURITY_POLICY`.
- **Reports Overview (`/reports?menu=overview`):** real R4 `/api/reports/*` server verification across 320, 430, 768,
  and 1440 px in light and dark themes under production `CONTENT_SECURITY_POLICY`, exact 1:1 fidelity between
  rendered metrics and `analyzeRecordedSession`/`compareRecordedSessions`, bounded `uPlot` canvas sizing with
  expandable accessible data-table disclosures, keyboard navigation and `44 px` touch targets across `BarGauge` /
  `Open in Screens` / `See comparison` links, and honest recording-in-progress, `Not available yet`,
  `Not enough data`, and empty-store states.
- **Reports Screens (`/reports?menu=screens`):** real R4 `/api/reports/*` server under production
  `CONTENT_SECURITY_POLICY` at 320, 430, 768, and 1440 px in light and dark themes: table cells equal R2 output,
  internal table scroll on phones, non-overlapping waterfall label/duration/track boxes, `?screen=` reload survival,
  keyboard row selection, Show details flame graph token colours, HiDPI canvas backing size, flame keyboard
  walk/zoom/Escape, span-table thread switching, and the no-time-to-ready, single-visit, unknown-screen, and
  no-details states.

- **Reports Sessions (`/reports?menu=sessions`):** real R4 `/api/reports/*` server under production
  `CONTENT_SECURITY_POLICY` at 320, 430, 768, and 1440 px in light and dark themes: table values and headline equal R2
  output, internal table scroll, AA text contrast for status chips and the Delete button, `44 px` touch actions,
  keyboard row selection and the delete confirm's focus path, an interrupted session, and an export → import → rename →
  keep → delete round trip with invalid-import errors, and deleting the last session (empty state, no `?session=`,
  also after reload).
- **Reports Compare (`/reports?menu=compare`):** the same server and widths in both themes: a comparable pair (rows,
  tiles, drivers and the technical table equal R2, AA contrast for deltas and verdict chips, internal table scroll), a
  not-comparable pair (every reason, no verdicts), the same session twice, fewer than two sessions, the Sessions
  selection becoming the after session, and a header pick, a conflicting link and a reload keeping the header and the
  downloaded Export on the shown after session.

Cover both themes, 320/430 px narrow layouts, a 768 px touch layout and 1440 px mouse/touch layouts. Browser
screenshots support review; geometric assertions enforce the bounds independently of OS font rasterization.
Add a focused case when changing a component's sizing/state contract, and document intentional exceptions.
