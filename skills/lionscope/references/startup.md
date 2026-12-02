# App startup: cold, warm and hot TTID and TTFD

Works without the SDK (system timings from `am start -W` and logcat); the SDK adds an in-app phase breakdown on
device protocol 15+.

# "App startup is slow" (cold / warm / hot TTID and TTFD)

1. `get_app_startup --type cold --limit 10` (or omit `--type` to see cold, warm, hot and unknown runs together):
   `summary.sdk` and `summary.adb` give per-source statistics (kept separate so in-app and system clocks are never
   mixed): `latest`/`min`/`median`/`max` for TTID and `latest`/`median` for TTFD. `runs` lists each launch newest first
   with `source` (`sdk` or `adb`), `linked` (and `linkedAdbId` when linked), `classificationSource`, `ttidMs`, `ttfdMs`,
   `sdkTtidMs`, `sdkTtfdMs`, `amStart`, and (with SDK protocol 15+) `phases`, `milestones`, plus overlapping `stalls`
   and `inflates`. Exactly one ADB cold row and one SDK cold row sharing the same PID and `/proc` start ticks link at
   read time; warm, hot, unmatched, and ambiguous rows appear separately per source.
2. Without the SDK, Lionscope still captures `am start -W`, `ActivityTaskManager` `Displayed` (TTID), `Fully drawn`
   (TTFD) and activity `Start proc` launches. With the SDK, check which phase dominates (`providers_and_app`,
   `application_on_create`, `activity_on_create`, `first_frame`, `to_fully_drawn`) and inspect overlapping stalls
   (`get_stalls`) or inflations (`get_layouts`).
3. To compare before and after a change with device control: `mark --label before`, run `launch_app --package-name <pkg> --cold true`
   a few times, read `get_app_startup --sinceMarker before --type cold`, apply the fix, reinstall, `mark --label after`,
   repeat, and compare `summary.sdk.cold.medianTtidMs` / `summary.adb.cold.medianTtidMs` and `medianTtfdMs`.
