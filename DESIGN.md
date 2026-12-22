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
- **Reports standalone page (`/reports`, [ADR 0006](docs/adr/0006-reports-performance-dashboard.md)):** separate
  Vite entry (`dashboard/reports.html` + `dashboard/src/reports/main.tsx`). Its approved Console target (R11–R18,
  epic `#177`) is defined in [Reports](#reports); until each page moves, the existing `--r-*` implementation and
  browser specs remain the reference (pre-redesign contract at `cd89480`). The **Live Profiler** link (`/`) stays
  in the Reports shell at every width (below `1024 px` it may sit in a menu; `44 px` below `640 px` or on coarse
  pointers).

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

> **Status:** Approved redesign target (epic `#177`, issues `#168`–`#176`). R12 (`#170`) analysis rules, plain
> comparison sentences, and the unified Reports time format are implemented in `protocol/src/reports/analysis/`;
> R11 (`#169`) Tailwind CSS v4 tokens (`palette.css` / `tailwind.css`), `shadcn/ui` Base UI primitives under
> `<CSPProvider disableStyleElements>`, shared `ConsoleShell`, compact `SessionHeader`, page-neutral console
> components, and owned `pages/{overview,screens,details,sessions,compare}/` slots are implemented in
> `dashboard/src/reports/`. R13–R18 build the Console pages and remove the legacy `--r-*` kit; until a page moves,
> its existing `--r-*` implementation inside its page `.r-view` wrapper and browser specs remain the reference
> (pre-redesign UI contract at `cd89480`).

Reports (`/reports`) is Lionscope's standalone post-session Console workbench ([ADR 0006](docs/adr/0006-reports-performance-dashboard.md),
epic `#177`, issues `#168`–`#176`). It uses a separate Vite entry (`dashboard/reports.html` +
`dashboard/src/reports/main.tsx`) so the Profiler bundle and styles never load Reports code, and keeps shareable,
reload-safe URL state (`?menu=overview|screens|sessions|compare&session=&screen=&before=&after=`). During the
redesign stack (R11–R17), unredesigned pages continue working inside the new shell until R15 (`#173`) removes
`FlameCanvas` and R18 (`#176`) removes the legacy `--r-*` kit and styles.

- **Console shell and navigation:** sticky `176 px` left sidebar at `1024 px` and above (reticle brand mark, four
  views — Overview, Screens, Sessions, Compare — contextual Status or Compare Verdict legend); collapses into a compact
  top bar below `1024 px`. The **Live Profiler** link (`/`) stays in the shell at every width (below `1024 px` it may
  sit in a menu; `44 px` below `640 px` or on coarse pointers).
- **Page-specific headers:** Overview and Screens carry the session picker, compact app/device/length/visit summary,
  recording status, Session info, and Export; Sessions carries storage use, next-to-remove session, visible
  recorder-off notice when off, and Import; Compare carries Before/After pickers and Swap. Sessions and Compare omit
  the redundant global session picker, Session info, and Export.
- **One raised panel per page:** each view places its primary workspace inside one `--panel` (`8 px` radius) on
  `--canvas`, leaving surrounding summaries and headings unboxed rather than using multi-card grids:
  - **Overview:** slowest screen first (hero figure, breakdown bar including time with no recorded step, and link to the
    previous comparable build when available), compact App start / Late frames / Other screens summary, the visits +
    late-frames chart panel (`VisitsPanel`, kept on canvas in production and to be tested with `10,000` visits in R13
    `#171`, with named time ranges, legend status filters, and an accessible table alternative), screen ranking, and
    Measured / Suspected findings kept apart.
  - **Screens:** sortable and searchable screen table (`ScreensTable`) above one `ScreenDetail` panel showing "Where the
    time goes" (including unexplained time), Measured and Suspected claims apart, "What to try" advice, and collapsible
    **Show details** with the virtualised `VisitWaterfall` and collapsed-by-default `FunctionTimesTable`.
  - **Sessions:** sessions table (`SessionsTable`) beside a sticky detail panel (`SessionPanel`) ordered frequent-to-rare:
    what the session says, Open overview, Compare with, Keep switch and Export, collapsible "Everything recorded about
    it", and Delete isolated at the bottom (opening an `alertdialog` with Cancel focused, returning focus to Delete on
    Escape/Cancel and moving focus to the outcome notice after deletion).
  - **Compare:** one plain answer first (`CompareAnswer`) plus App start, Late frames (judged only with at least
    `1,000` frames per side), and shared setup summary above the `ChangeTable` panel (or `NotComparable` notice listing
    every difference) and same-direction step causes, with technical comparison details collapsed underneath.
- **Data honesty:** presentation components render `protocol/src/reports/analysis/` output without recomputing verdicts
  or inventing numbers. Missing values read `Not available yet`, small samples read `Not enough data`, and an imported
  copy is never auto-selected as the default `before` session.

### Tokens and theme

Each token role has one job, and the three roles never share a token:

- **Interaction (`--accent*`):** links, current navigation bar, selected controls, and `:focus-visible` outlines.
- **Status (`--slow*`, `--mid*`, `--ok*`, `--none`):** performance status and comparison slowdowns only, always paired
  with a geometric shape and a word. Strong colour is reserved strictly for problems and interactive links;
  `--slow-fill` + `--slow-fill-ink` is reserved for the one loud headline or selected problem on a page.
- **Neutral data (`--data-1`, `--data-2`, `--data-line`, `--track`, `--grid`):** measured durations and chart geometry
  that are not a verdict. Off-waiting-path and unexplained work use diagonal `--data-line` stripes (`.bar-striped`) so
  they stay distinct from solid waiting-path bars without colour.
- **Brand dot (`--brand-dot`):** belongs exclusively to the reticle logo mark and encodes nothing.

In shadcn/ui's Tailwind theme mapping, `accent` and `accent-foreground` map to hover surfaces (`--hover` /
`--ink-strong`), while the interactive `--accent` role maps to `link`, `primary`, and `ring`; never use Tailwind's
`accent` utilities for links or focus rings.

Theme follows OS preference by default and switches via `:root[data-theme]` (**System / Light / Dark**, persisted in
`localStorage` under `lionscope.reports.theme` with `<meta name="theme-color">` synced).

| Role            | Dark (Neutral) | Light     | Lowest contrast (Dark / Light)                    | Needed  |
| --------------- | -------------- | --------- | ------------------------------------------------- | ------- |
| `canvas`        | `#141414`      | `#eff1f4` | Surface or decoration                             | —       |
| `panel`         | `#202020`      | `#ffffff` | Surface or decoration                             | —       |
| `raised`        | `#2c2c2c`      | `#e6e9ee` | Surface or decoration                             | —       |
| `hover`         | `#373737`      | `#dbe0e7` | Surface or decoration                             | —       |
| `overlay`       | `#2a2a2a`      | `#ffffff` | Surface or decoration                             | —       |
| `divider`       | `#343434`      | `#d5dae1` | Surface or decoration                             | —       |
| `accent-wash`   | `#2c2c2c`      | `#dfe4eb` | Surface or decoration (active nav wash)           | —       |
| `slow-zone`     | `#2a1e1d`      | `#fdf3f2` | Surface or decoration                             | —       |
| `slow-fill`     | `#ff5d52`      | `#b5160f` | Surface backing `slow-fill-ink` (loud slow badge) | —       |
| `track`         | `#2c2c2c`      | `#e6e9ee` | Surface or decoration                             | —       |
| `grid`          | `#2e2e2e`      | `#e8ebef` | Surface or decoration                             | —       |
| `brand-dot`     | `#f0434b`      | `#d7262f` | Logo mark only                                    | —       |
| `ink-strong`    | `#fafafa`      | `#0c1219` | `11.41:1` / `14.18:1` on `hover`                  | `4.5:1` |
| `ink`           | `#dedede`      | `#232c37` | `8.85:1` / `10.65:1` on `hover`                   | `4.5:1` |
| `ink-muted`     | `#a8a8a8`      | `#505c6a` | `5.01:1` / `5.14:1` on `hover`                    | `4.5:1` |
| `accent`        | `#86b1fa`      | `#0a59ad` | `5.49:1` / `5.20:1` on `hover`                    | `4.5:1` |
| `slow-text`     | `#ff8f86`      | `#9c140e` | `6.33:1` / `6.85:1` on `raised`                   | `4.5:1` |
| `mid-text`      | `#e9c06d`      | `#7a4d00` | `8.13:1` / `5.97:1` on `raised`                   | `4.5:1` |
| `ok-text`       | `#b6b6b6`      | `#4a5663` | `6.89:1` / `6.16:1` on `raised`                   | `4.5:1` |
| `accent-ink`    | `#0f1d36`      | `#ffffff` | `7.75:1` / `6.90:1` on `accent`                   | `4.5:1` |
| `slow-fill-ink` | `#240503`      | `#ffffff` | `6.32:1` / `6.80:1` on `slow-fill`                | `4.5:1` |
| `control-line`  | `#7b7b7b`      | `#76818f` | `3.30:1` / `3.25:1` on `raised`                   | `3:1`   |
| `slow`          | `#ff5d52`      | `#b5160f` | `3.93:1` / `5.13:1` on `hover`                    | `3:1`   |
| `mid`           | `#e3ae42`      | `#ab6f00` | `5.89:1` / `3.16:1` on `hover`                    | `3:1`   |
| `ok`            | `#8e8e8e`      | `#75808c` | `3.63:1` / `3.03:1` on `hover`                    | `3:1`   |
| `none`          | `#8a8a8a`      | `#75808c` | `4.05:1` / `3.30:1` on `raised`                   | `3:1`   |
| `data-1`        | `#b0b0b0`      | `#3f4a56` | `6.44:1` / `7.42:1` on `raised`                   | `3:1`   |
| `data-2`        | `#787878`      | `#78828d` | `3.16:1` / `3.21:1` on `raised`                   | `3:1`   |
| `data-line`     | `#8a8a8a`      | `#75808c` | `4.05:1` / `3.30:1` on `track`                    | `3:1`   |

Colour-vision separation across all eight role pairs (`slow/mid`, `slow/ok`, `mid/ok`, `slow/data-1`, `mid/data-1`,
`accent/mid`, `accent/slow`, `accent/data-1`) requires an OKLab × 100 distance of at least `10` for normal vision and
`6` for simulated protanopia and deuteranopia (prototype worst cases: dark `11.6` normal / `8.6` protan on `slow/ok` /
`9.0` deutan on `slow/mid`; light `14.3` normal / `9.9` protan on `slow/data-1` / `9.3` deutan on `slow/mid`).

### Density and typography

Reports uses self-hosted `IBM Plex Sans` (`--font-ui`, with `font-variant-numeric: tabular-nums`) for UI and prose,
and `IBM Plex Mono` (`--font-code`) for screen keys and function/method names. Type steps are `12 px` (`0.75rem`,
labels, meta, axes, waterfall), `13 px` (`0.8125rem`, default body, controls, tables), `15 px` (`0.9375rem`, section
headings, brand), `22 px` (`1.375rem`, page/screen headings and detail figures), and `64 px` (`4rem`, `.figure-hero`,
used once per page for the primary answer). Corner radii are `3 px` (badges and bars), `4 px` (controls and active
navigation items), and `8 px` (panels and dialogs).

| Element                                                  | Desktop mouse                                      | Narrow (`< 640 px`) or coarse pointer                                              | Purpose                                                 |
| -------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Console sidebar / top bar                                | `176 px` sticky rail (`>= 1024 px`), `32 px` items | Top bar (`< 1024 px`), `44 px` touch items                                         | Compact navigation without stealing table width         |
| Primary buttons, default selects, inputs, screen rows    | `32 px`                                            | `44 px` min-height (`.touch-target`), `16 px` input text below `640 px`            | Dense desktop alignment with accessible touch targets   |
| Compact toolbar buttons, small selects, waterfall search | `28 px`                                            | `44 px` min-height (`.touch-target`), `16 px` input text for search below `640 px` | High-density detail toolbars                            |
| Visit waterfall rows                                     | `28 px` wide mouse / `44 px` wide coarse           | `52 px` narrow (`< 640 px` container, bar under name); `28 px` sticky axis         | Multi-thread timeline alignment and readable phone rows |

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
explaining direct timing on the waiting path; **Suspected** uses a dashed outline with a tooltip and visible "To
confirm:" guidance. Estimated time-to-ready figures carry a `~` prefix. Session state labels (`Recording`, `Complete`,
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

Reports uses `shadcn/ui` built on Base UI with Tailwind CSS, isolated to the Reports entry (`dashboard/reports.html`).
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
- **Our own:** domain-specific Console views, waterfall, canvas charts, tables, status/verdict/evidence indicators, and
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
- **Device mirror:** initially shown in Storage/Network, independently hideable, with a closable narrow overlay.
- **Permissions:** top-bar fit, four switches, live dependency updates, failure without optimistic state,
  keyboard opening/closing and focus restoration. Cover the full app header at each existing viewport.
- **Screen Summary & Timeline:** Visits default on v16 data with By screen toggle, Visit Summary with notices,
  Wide Span Timeline with thread swimlanes, dashed background spans, keyset paging (`Load next 100`), Span
  Inspector with HTTP detail and Open in Network actions, Escape unwind, empty state without overflow, and
  Perfetto overlays across API 31+ (FrameTimeline, GC, Main state with non-red IO wait), API 29–30 (CPU frames
  and FrameMetrics note), no-trace optional card, API 28 SDK-only card (capture/export hidden), approximate/
  truncated styling, and Export `.pftrace`.
- **Profiler ↔ Reports links:** the top-bar Reports link and the Reports shell's Live Profiler link at every
  viewport: inside the viewport (below `1024 px` Live Profiler may sit in a menu), not overlapping the brand,
  Permissions or server link, touch-sized where required, keyboard-reachable and opening their page with Enter.
- **Reports shared checks (R11–R17, `#169`–`#175`):** verified at `320`, `390`, `768`, `1024`, and `1440 px` (`320 px`
  stays supported; `390 px` replaces `430 px` for Reports only) in dark and light themes under production
  `CONTENT_SECURITY_POLICY`: `0` CSP violations, `0` `<style>` elements, keyboard traversal with visible focus, WCAG AA
  contrast, and zero horizontal page overflow (wide tables scroll internally).
- **Reports shell & UI kit (R11, `#169`):** Profiler bundle and styles unchanged, System/Light/Dark override,
  `?menu=&session=&screen=&before=&after=` reload survival, unknown-session recovery, popups/selects under CSP,
  self-hosted fonts, Live Profiler reachable at every width, and legacy pages working inside the new shell.
- **Reports Overview (R13, `#171`):** exact fidelity to R12 output, slowest-screen hero above the fold at `390 px`,
  previous comparable build link, canvas chart tested with `10,000` visits plus named time ranges, legend filters, and
  accessible table, Measured and Suspected findings apart, and empty/recording/partial states.
- **Reports Screens & Show details (R14 `#172`, R15 `#173`):** table sort/search, keyboard row selection, `?screen=`
  reload survival, unexplained time / Measured vs Suspected / advice, virtualised `VisitWaterfall` tested at the
  `1,500`-step limit (ARIA tree keyboard walk, filters, search, inline facts, zoom), and `FunctionTimesTable` marking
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
