# Lionscope dashboard design contract

Lionscope is a compact debugging workbench. Data, the selected app and the consequences of an action stay
visible together. Use Obsidian Signal with thin separators and self-hosted Inter for controls and prose, IBM Plex Mono for identifiers and exact values. ENERGY 1 / RHYTHM 1 / MOTION 1.

Read this before changing dashboard layout, controls, typography, themes or responsive behavior. Existing
components and [tokens](dashboard/src/styles/tokens.css) are the implementation reference. Deliberate changes
to these contracts need an updated rule and a reason in the same scope as their implementation and checks.

## Unified navigation

In Live, arrows move through the visible radio options, Home and End jump to the ends and Space activates the focused option.
Keep the drawer open during arrow navigation so a filtered list remains usable.

Use 8 px corners for standard controls and 12 px corners for Reports cards, including loading, empty and error states. Below 640 px use
at least 1rem for editable Inspector and Network fields to avoid focus zoom. Check selected text on
`--accent-wash`, including Compose labels and HTTP redirects.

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

- Storage uses the owned Base UI Select for keyboard navigation and a viewport-bounded database list.
  Retain the 10 px chevron inset and truncate long trigger values. The Storage source browser, results
  and editor use separate cards. Device & E2E docks the mirror on the right and stacks it above App Setup
  at 1024 px and below to keep device controls reachable.
- For native fields use [Select](dashboard/src/components/ui/Select.tsx) for a native select with a dashboard chevron. Keep its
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
- Network starts with the mirror docked on the right. Storage and Heap start full width for analysis.
  Each remembers its own desktop choice. Visit waterfall always uses the full workbench. At 1024 px and
  below, open optional mirrors only on request so moving through the rail never transfers focus to a drawer.
  Keep the mirror in a 12 px card with settings in the header and navigation under the screen.
- Layout Inspector places the hierarchy and source beside properties and the box model from 680 px of
  panel width. Network splits requests and detail from 810 px. Both dock the mirror on the right and
  stack the data cards when narrower. Use the owned Base UI selects for visibility and HTTP methods so
  nested menus share the shell’s keyboard and CSP behavior. Keep the annotation table usable as rows on phones.
- Network detail actions wrap and move below the request title when their container is 520 px or narrower.
  Copy cURL reuses the shared copy control, with a visible, accessible reason when unavailable; action targets
  are at least 44 px below 640 px or with a coarse pointer.
- Keep empty, loading, error, disabled and success states readable at the same panel widths as populated data.
- Permissions open from the command bar, rail or drawer, with four labeled switches in a Base UI modal dialog. Keep it within
  the viewport with internal scrolling. Show server-confirmed state, pending/offline/error feedback and the
  Storage read/write dependency; Escape closes and returns focus. Permission changes do not add workspace tabs.
- Use a flush-left 56 px icon rail at 1024 px and above. Label Live, Reports and Artifacts.
  Show tooltips after 250 ms of hover or on keyboard focus. Dismiss on leave, blur, Escape or activation. Below that width, open a full-width navigation
  drawer with the recording timer and Stop above the mode selector. Keep device, app, session controls,
  Android CLI, Install APK, Permissions, help and theme in the command bar. Installation requires a selected device and device control.
- Live, Reports and Artifacts share one Vite entry and a persistent session. Use real links, pushState
  and Back/Forward. Keep the live mirror, drafts and filters mounted when changing modes.
- Live Performance docks the collapsible mirror on the right at 1025 px and above. Below that width the
  mirror opens as a drawer. Four cards track CPU, memory, frame rate and the last observed startup TTID.
  Keep p90, budget and warnings with FPS. Telemetry carries request rate, late frames and threads so the
  overview fits beside the mirror. Use one scrolling analysis tab row. Full-width Logcat defaults to a tenth
  of the chart column to leave room for the overview tracks and keeps the saved resize preference. Heap expands across the chart and analysis columns
  for snapshot comparison. Label file deltas separately from shallow bytes and only compare files from the
  same app, device and format. Never infer retention or leak suspects from shallow size.
- Profiler's **Visits** tab opens on **Visits** when protocol 16 visit data exists (with **By screen** one click
  away). Selecting a protocol 16 visit opens the same virtualized waterfall as Reports > Screens so the
  two paths share step classification, keyboard navigation and zoom. Summary remains available beside
  the charts. The focus view (`data-focus="timeline"`) gives the waterfall and its 268 px inspector the
  centre and side columns. Below 1024 px the inspector stacks beneath the tree. **Back to Live charts**
  or Escape restores the charts and focus without stopping the session.
- When an overlapping Perfetto capture exists, compact system-trace strips render above the waterfall
  on its zoomable ruler (API 31+ FrameTimeline app/SF jank and Compose recomposition when available,
  segmented CPU frames with a FrameMetrics note
  on API 29–30, ART GC pills with a non-red pause tick, and a Main thread state ribbon), with roving-tabindex
  keyboard access (`ArrowLeft`/`ArrowRight`/`Home`/`End`), per-strip `partial` badges when a section hits its
  query limit, and an inline live detail bar. Both the Visit Summary Perfetto card and the timeline header
  expose **Export `.pftrace`** with an accessible other-process notice and a confirmation dialog that
  focuses Cancel to prevent unintended disclosure. Only confirmation starts a `HEAD` availability check for `Exporting…` (`aria-busy`) loading state and
  `role="alert"` error feedback without buffering trace bytes in JS memory. Visit Summary also adds the Main
  thread state breakdown, GC table, and API 29–30 slow CPU frame phases. Approximate or truncated findings use
  dashed card borders, `~` prefixed italic values, and explicit badges (`Wall-clock approx`, `Truncated`,
  `Lower bound`). Without a trace, strips stay hidden and Visit Summary shows one quiet **System trace ·
  Optional** card on API 29+ (with Capture/Stop) or **System trace · Unavailable** on API 28 and below (capture
  and export hidden).
- Load Reports lazily at `/reports` or `/reports/` under [ADR 0007](docs/adr/0007-unify-obsidian-signal-shell-and-android-cli.md).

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

For `/reports`, theme tokens, contrast/colour-vision rules, and CSP constraints live in [Reports](#reports).

## Reports

Use the shared rail and drawer for Overview, Screens, Sessions and Compare. Keep the reading guide,
recorder state and skip link available down to 320 px.
Session, screen and comparison picks live in the URL. Show details adds `details=1` to Screens and supports
Back, Forward and reload.

- **Overview** pairs four metrics with aligned uPlot canvases. The timeline uses status shapes, dashed
  thresholds, keyboard selection, filters and an accessible paged table. Screen ranking bars encode mean wait
  by category on a common scale. Labels show median readiness. Keep overlapping steps on separate lanes.
  Bottlenecks retain the unit of impact, startup phases and all affected screen links.
- **Screens** shows a sortable latency table with a visit strip, selecting up to 12 points including the
  extremes. The selected row opens a category breakdown and optional evidence and advice.
- **Show details** uses the retained visit slots. Thick bars show self wait, thin lines span waiting children
  and hatching identifies non-blocking work. Keep the selected step beside the virtual tree on desktop and
  below it on phones. Function times start collapsed.
- **Sessions** shows recording state, capacity, a bookmark for kept sessions, import provenance and slow visits
  as a fraction of timed visits. Open Summary for the slowest screens at every width. Use the selected session panel for mutations and confirm deletion.
- **Compare** places signed changes above paired bars. Only show deltas when analysis permits a verdict.
  Keep same-direction drivers in Changed steps and explain offsets separately.

Keep methodology, counts, confirmation steps and extended metadata available through labelled help controls,
native disclosures and evidence tooltips. Preserve the protocol's units, uncertainty markers and verdicts.
On the three-record browser fixture the default views must use at least 60% fewer words than R19 at 390 and
1440 px in both themes, measured from the full body text with the same records and selections.

### Tokens and theme

Use `dashboard/src/styles/palette.css` and its tested mirror `paletteTokens.ts`. System follows the OS.
Explicit choices use `lionscope.theme` and migrate `lionscope.reports.theme` when the shared key is absent.
Repaint canvases and update theme metadata on changes, including changes from another tab.

| Role                    | Dark                              | Light                             |
| ----------------------- | --------------------------------- | --------------------------------- |
| Canvas / panel          | `#0B0B0D` / `#141417`             | `#F8F7F4` / `#FFFFFF`             |
| Raised / divider        | `#1C1C21` / `#27272E`             | `#F0EEE9` / `#E2DFD7`             |
| Strong / secondary text | `#F4F3F0` / `#A1A09A`             | `#181715` / `#5E5B54`             |
| Action / on action      | `#F59E0B` / `#141007`             | `#B45309` / `#FFFFFF`             |
| Active text             | `#FBBF24`                         | `#702D05`                         |
| Slow / mid / OK marks   | `#F87171` / `#FFEB79` / `#34D399` | `#B91C1C` / `#AB6F00` / `#047857` |

Require 4.5:1 text and 3:1 graphical contrast. Use the deeper copper for light links on all tested
surfaces and a separate gold for the mid diamond to keep statuses distinct from the amber action. Keep the OKLab
minimums of 10 normally and 6 under protan, deutan and tritan simulation for tested pairs. Pair colours
with labels and values. Unattributed time uses diagonal hatching.

### Density and typography

Reports uses self-hosted `Inter Variable` (`--font-ui`, with `font-variant-numeric: tabular-nums`) for UI and prose,
and `IBM Plex Mono` (`--font-code`) for screen keys and function/method names. Type steps are `12 px` (`0.75rem`,
labels, meta, axes, waterfall), `13 px` (`0.8125rem`, default body, controls, tables), `15 px` (`0.9375rem`, section
headings, brand), `22 px` (`1.375rem`, page/screen headings and detail figures), and responsive metric values up to `34 px`. Use tabular numerals. Use 12 px panel corners and 12 px gutters to separate independent tasks. On desktop, place
the visit timeline beside the ranking and give each evidence group its own card. Stack these panels below
1024 px. Keep the session detail sticky beside its table from 1280 px. Use separate cards for each delta,
with thin Before and thick After bars scaled to the larger reading within each decided metric. Omit the
pair when the metric has no verdict. Overview sparklines show up to 24 recent timed observations.

| Element                                                  | Desktop mouse                            | Narrow (`< 640 px`) or coarse pointer                                              | Purpose                                                 |
| -------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Shared workspace rail                                    | `56 px` wide                             | Workspaces drawer (`< 1024 px`), `44 px` touch items                               | Compact navigation without stealing table width         |
| Primary buttons, default selects, inputs, screen rows    | `32 px`                                  | `44 px` min-height (`.touch-target`), `16 px` input text below `640 px`            | Dense desktop alignment with accessible touch targets   |
| Compact toolbar buttons, small selects, waterfall search | `28 px`                                  | `44 px` min-height (`.touch-target`), `16 px` input text for search below `640 px` | High-density detail toolbars                            |
| Visit waterfall rows                                     | `36 px` wide mouse / `44 px` wide coarse | `52 px` narrow (`< 640 px` container, bar under name); `28 px` sticky axis         | Multi-thread timeline alignment and readable phone rows |

Reports stays supported at `320`, `390`, `768`, `1024`, and `1440 px` (`390 px` replaces `430 px` for Reports only;
Profiler widths do not change), with zero horizontal page overflow (wide tables scroll internally inside their
containers) and the primary hero figure above the fold at `390 px`. Reduced-motion preferences
(`prefers-reduced-motion: reduce`) collapse transitions and animations.

### Status, verdict and evidence vocabulary

Reports never conveys status or verdict by colour alone. Every status uses its `12 × 12` geometric glyph plus one fixed
word. When a measurement exists, evaluate rows top to bottom; the first matching row wins (`Slow` overrides all, and
`Sometimes slow` overrides `A bit slow` and `OK`):

| Status           | Word                  | Rule                                                                                         | `12 × 12` Shape        | Tokens                                                                 |
| ---------------- | --------------------- | -------------------------------------------------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| `slow`           | **Slow**              | Typical (median) visit `> 1.5 s`, startup `>=` Android vitals limit, or late frames `> 10 %` | Solid square           | `--slow` / `--slow-text` (`--slow-fill` + `--slow-fill-ink` when loud) |
| `sometimes_slow` | **Sometimes slow**    | Typical visit `<= 1.5 s`, at least one visit `> 1.5 s`                                       | Half-filled square     | `--slow` / `--slow-text`                                               |
| `a_bit_slow`     | **A bit slow**        | Typical visit `1.0–1.5 s` or late frames `5–10 %`                                            | Solid diamond          | `--mid` / `--mid-text`                                                 |
| `ok`             | **OK**                | Typical visit `< 1.0 s`, startup below limit, or late frames `< 5 %`                         | Open ring              | `--ok` / `--ok-text`                                                   |
| `unavailable`    | **Not available yet** | Missing measurement                                                                          | Dashed horizontal line | `--none` / `--ink-muted`                                               |

Compare verdicts pair a fixed `12 × 12` path with plain text:

- **Screens and app start (TTID):** requires `>= 3` timed visits or launches per side (otherwise **Not enough data**),
  using the `max(0.10 s, 10 %)` deadband:
  - **Slower** (**Probably slower** when estimated): upward triangle in `--slow` / `--slow-text` (or `--slow-fill` +
    `--slow-fill-ink` for the main slowdown) when increase is `>= max(0.10 s, 10 %)`.
  - **Faster** (**Probably faster** when estimated): downward triangle in neutral `--ink-strong` (no green status
    colour) when decrease is `>= max(0.10 s, 10 %)`.
  - **No real change**: double horizontal bars in `--ink-muted` when change is below `max(0.10 s, 10 %)`.
  - **Not comparable** (app start inside a comparable pair when one session used the SDK and the other used adb;
    see [compare.ts](protocol/src/reports/analysis/compare.ts)): not-equal mark (`≠`) in neutral `--ink-muted`, paired
    with the reason (`different measurement source: SDK vs adb`).
- **Late frames (percentage):** requires at least `1,000` frames per side (otherwise **Not enough data**), using
  `METRIC_DEADBANDS.percent` in [constants.ts](protocol/src/reports/analysis/constants.ts) (`< 0.5` percentage points,
  or `< 5 %` relative while `< 2.0` percentage points):
  - **More**: upward triangle in `--slow` / `--slow-text`.
  - **Fewer**: downward triangle in neutral `--ink-strong`.
  - **No real change**: double horizontal bars in `--ink-muted`.
- **Not enough data** / **Not available yet**: three horizontal dots in `--ink-muted`.
- **Only before** / **Only after**: horizontal dash in `--ink-muted`.
- **Honesty rule:** **Not enough data** and **Not comparable** views must never contain the words "slower" or "faster".

Evidence labels carry no status hue (`--control-line` + `--ink`): **Measured** uses a solid outline with a tooltip
explaining direct timing on the waiting path; **Suspected** uses a dashed outline with a tooltip and expandable confirmation guidance. Estimated time-to-ready figures carry a `~` prefix. Session state labels (`Recording`, `Complete`,
`Interrupted`) and `Kept` / `Imported` tags are neutral (no status colour).

### Time format

The single Reports time format and comparison sentences live in `protocol/` (R12, `#170`); the dashboard only renders
them:

- `0` → `0 s`.
- Rounded duration `>= 100 ms` (`>= 0.1 s`) → seconds with two decimal places (`0.10 s`, `0.31 s`, `1.92 s`).
- `10 ms` to `< 100 ms` → rounded whole milliseconds (`38 ms`).
- Non-zero `< 10 ms` → milliseconds with up to one decimal (`1.4 ms`, omitting trailing `.0`).
- Signed deltas use `+` and the minus sign `−` (`+0.31 s`, `−0.31 s`, `0 s`).
- Chart and waterfall axis ticks always use seconds (`0 s`, `0.5 s`, `1 s`) with only as many decimal places as the
  tick step requires.
- Missing measurements read `Not available yet` (never `0 s`), except in table cells where the row already states why
  (for example its status column reads `Not available yet`), where a visual dash (`–`) may be shown while screen readers
  still hear `Not available yet` (`NoValue`); estimates prefix `~`; session clock positions use `m:ss`.

### Component framework: stock, adapted and own

Use the shared `dashboard/src/ui/` primitives built on Base UI with Tailwind CSS.
Exact package versions are decided in R11 (`#169`); the contract is static build-time CSS compatible with
`style-src 'self'`, component source owned in this repository, and role tokens mapped through Tailwind's `@theme inline`
block.

- **Stock:** generated `shadcn/ui` primitives on Base UI styled solely with Reports role tokens. Use stock primitives
  whenever default markup, keyboard handling, and ARIA semantics match.
- **Adapted:** locally modified primitives (or hand-written primitives in the same `shadcn/ui` + Base UI style, such as
  `alert-dialog` and `switch`). All adaptations must be intentional and documented: remove dark input background tints,
  bind popups to `--overlay`, darken dialog backdrops without blur, set `alignItemWithTrigger={false}` on
  `SelectContent`, and wrap the app root in `<CSPProvider disableStyleElements>` with `.base-ui-disable-scrollbar` CSS
  so Base UI never injects `<style>` elements under CSP.
- **Our own:** domain-specific Reports views, waterfall, canvas charts, tables, status/verdict/evidence indicators, and
  workflows built on top of stock/adapted primitives. Keep pure UI view-model helpers (`waterfallModel`, `functionTimes`,
  `timelineModel`, `breakdownModel`, `useSortedRows`) separate from React components, while session analysis,
  comparisons, comparison sentences, and time formatting remain in `protocol/src/reports/analysis/`.

| Scope        | Stock                                           | Adapted                  | Our own                                                                                                                             |
| ------------ | ----------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| All pages    | `dialog`, `popover`, `dropdown-menu`, `tooltip` | `button`, `select`       | `ConsoleShell`, `BrandMark`, `SessionHeader`, `SessionControls`, `SessionFacts`, `Status`, `EvidenceLabel`, `NoValue`, `StateViews` |
| Overview     | `popover`, `select`                             | none                     | `SlowestScreen`, `BreakdownBar`, `VisitsPanel`, `TimelineChart`, `TimelineTables`, `ScreenRanking`, `Findings`                      |
| Screens      | `input`, `collapsible`                          | none                     | `ScreensTable`, `SortHeader`, `VisitStrip`, `ScreenDetail`, `BreakdownRows`                                                         |
| Show details | `select`, `input`, `collapsible`                | none                     | `VisitWaterfall`, `WaterfallTree`, `WaterfallRowView`, `StepFacts`, `FunctionTimesTable`                                            |
| Sessions     | `input`, `collapsible`                          | `alert-dialog`, `switch` | `SessionsHeader`, `SessionsTable`, `SessionPanel`, `SessionState`, `RenameForm`, `DeleteSession`, `Notice`                          |
| Compare      | `collapsible`, `select`                         | none                     | `ComparePage`, `CompareAnswer`, `ChangeTable`, `Causes`, `CompareDetails`, `NotComparable`, `Verdict`                               |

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
- **Device mirror:** Storage starts hidden, Network starts docked on desktop, and narrow overlays start closed.
- **Permissions:** top-bar fit, four switches, live dependency updates, failure without optimistic state,
  keyboard opening/closing and focus restoration. Cover the full app header at each existing viewport.
- **Screen Summary & Timeline:** Visits default on v16 data with By screen toggle, Visit Summary with notices,
  Shared visit waterfall with hatched parallel steps, keyset paging (`Load next 100`), step inspector with HTTP detail and Open in Network actions, Escape unwind, empty state without overflow, and
  Perfetto overlays across API 31+ (FrameTimeline, GC, Main state with non-red IO wait), API 29–30 (CPU frames
  and FrameMetrics note), no-trace optional card, API 28 SDK-only card (capture/export hidden), approximate/
  truncated styling, and Export `.pftrace`.
- **SPA navigation:** run `unifiedShellSweep.spec.ts` across all ten routes in both themes at 320, 390,
  768, 1024, 1100 and 1440 px. Check visible focus, text and focus contrast, page width, local assets and zero
  style elements under production CSP. Keyboard activation and history traversal preserve the live recording and socket.
  Check focus restoration, the CLI states, Install APK and Permissions under production CSP.
- **Reports shared checks (R20, `#191`):** verified at `320`, `390`, `768`, `1024`, and `1440 px` (`320 px`
  stays supported; `390 px` replaces `430 px` for Reports only) in dark and light themes under production
  `CONTENT_SECURITY_POLICY`: `0` CSP violations, `0` `<style>` elements, keyboard traversal with visible focus, WCAG AA
  contrast, and zero horizontal page overflow (wide tables scroll internally).
- **Reports shell & UI kit (R11, `#169`):** Lazy route chunks, System/Light/Dark override,
  `?menu=&session=&screen=&details=&before=&after=` reload survival, unknown-session recovery, popups/selects under CSP,
  self-hosted fonts, Live Profiler reachable at every width, and the pre-redesign recording loading in every view.
- **Reports Overview (R13, `#171`):** exact fidelity to R12 output, slowest-screen hero above the fold at `390 px`,
  previous comparable build link, canvas chart tested with `10,000` visits plus named time ranges, legend filters, and
  accessible table, Measured and Suspected findings apart, and empty/recording/partial states.
- **Reports Screens & Show details (R14 `#172`, R15 `#173`):** table sort/search, keyboard row selection, `?screen=`
  reload survival, unexplained time / Measured vs Suspected / advice, virtualised `VisitWaterfall` tested at the
  `1,500`-step limit (ARIA tree keyboard walk, filters, search, step inspector, zoom), and `FunctionTimesTable` marking
  steps and scrolling to first match.
- **Reports Sessions (R16, `#174`):** storage use / next-to-remove / recorder-off, keyboard row selection, inline
  Rename, Keep switch, Export, Import validation errors, Delete `alertdialog` focus path (Cancel focused, focus back to
  Delete on cancel, focus to outcome notice on delete), deleting the last session (clears `?session=` and shows empty
  state across reload), a late `DELETE` response never overriding a newer selection, optional imported marker
  round-tripping with older recordings and exports, and recording/interrupted/kept/imported/full/empty/failed-action
  states.
- **Reports Compare (R17, `#175`):** Before/After pickers and Swap, all outcomes (real change, no real change, not
  enough data, not comparable — never saying "slower" or "faster" on not-enough-data or not-comparable), app start
  **Not comparable** (SDK vs adb) with reason, late frames `< 1,000` frames as **Not enough data**, fewer than two
  sessions, the same session picked twice, Sessions selection becoming `after` with header pick / conflicting link /
  reload / Export all following one effective `after` session, never auto-picking an imported copy as default
  `before`, deleting a session being compared falling back to a real pair across reload, and handling a link to a
  deleted session.

Cover both themes, 320/430 px narrow layouts for the Profiler workbench (320, 390, 768, 1024, and 1440 px for Reports),
a 768 px touch layout and 1440 px mouse/touch layouts. Browser screenshots support review; geometric assertions enforce
the bounds independently of OS font rasterization. Add a focused case when changing a component's sizing/state
contract, and document intentional exceptions.
