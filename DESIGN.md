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
- **Profiling Report (`?view=report`):** Dedicated 6th workspace using scoped _Editorial Performance Brief_
  Light (`#f5f4f0` paper ground, `#ffffff` cards) and Dark (`#0d1117` / `#151b23`) tokens under `.report-root`
  with bundled IBM Plex Sans/Mono (zero bleed into Live Profiler tokens). Mounts lazily behind
  `hasVisitedReport` outside `<Activity>`, hides `<DeviceColumn>`, `<DeviceToggle>`, and `<SidePanel>` so
  `scrcpy` pauses while reading reports, and wraps its root in `<CSPProvider disableStyleElements>` with static
  `.base-ui-disable-scrollbar` for strict `style-src 'self'` CSP compliance. Desktop uses a 5-column KPI grid
  (reflowing to 3 / 2 / 1 columns on narrower widths), 3-column bottlenecks, a 2-column attribution and Screen
  Pain Scorecard layout (`@tanstack/react-table` v9 isolated in leaf components), embedded per-screen
  `FlameView` + `SpanInspectorPanel`, synced uPlot overview charts, and Base UI `<Tabs>` evidence tables.
  **Compare (Before vs After)** mode (`?view=report&compare=1&before=...&after=...`) adds a segmented
  `Single Report` / `Compare (Before vs After)` mode toggle, Before/After snapshot pickers with **Swap**,
  grouped `Critical`/`Warning`/`Info` condition checks (or a compact `Conditions matched` strip), a 4-column
  Executive KPI Delta grid (reflowing to 2 / 1 columns) honoring diff deadband noise floors and direction
  icons/badges, Before vs After main-thread attribution `pp` share bars, and isolated `@tanstack/react-table`
  v9 Screen and Library delta tables with visibly separated dashed **Unpaired** (`Before only` / `After only`)
  sections outside paired aggregate rollups. Narrow (`<= 640 px`) and coarse-pointer targets are `>= 44 px`
  with internal table scrolling and zero horizontal page overflow.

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
- **Profiling Report:** Light and Dark Editorial Brief across 320, 430, 768, and 1440 px viewports; screen
  and attribution filters; bottleneck jump-to-flame and Time Order / Left-Heavy / Side-by-Side switching;
  Supporting Evidence tabs; Save, Rename/Edit, Export link, Delete, and Import JSON flows; empty and ADB-only
  states; hidden device mirror while on Report; Before vs After Compare mode (Saved vs Saved, Saved Baseline
  vs Live Session, Swap, same-snapshot guidance, `Conditions matched` and grouped `Critical`/`Warning`/`Info`
  condition mismatches, paired rollups separated from `Before only`/`After only` screen and library tables,
  and column sorting); and production-CSP verification across both Single and Compare modes against built
  `dashboard/dist` served through `createLionscopeServer` with zero `securitypolicyviolation` events.

Cover both themes, 320/430 px narrow layouts, a 768 px touch layout and 1440 px mouse/touch layouts. Browser
screenshots support review; geometric assertions enforce the bounds independently of OS font rasterization.
Add a focused case when changing a component's sizing/state contract, and document intentional exceptions.
