# Operating the device: input, reproducing issues and verifying fixes

Every tool here needs the device-control permission (check `status`). Operate only the device the user named.

## Operating the screen

Prefer `get_ui_tree` with `tap_element`, `wait_for` and `scroll_to` (element-based) over `screenshot` + `tap`
(coordinates). Select a text field by `hint` (its placeholder) rather than `text`: an empty field reports its hint
as its text, so `text` stops matching once the field is filled (`hint` keeps matching where `get_ui_tree` lists
hints). `tap_element` returns the element after the tap (`after`, `checked`, `screenChanged`) and `type_text` the
field after typing (`field`, `sameField`, `matches`; pass `field` so `matches` can compare with the text before):
read them before assuming the action worked. `type_text` inserts at the caret, which lands where the field was
tapped: to add to a filled field use `type_text --text <text> --mode append`, to overwrite it `--mode replace`
(with `--text ""` it clears the field). `launch_app` starts an app and `stop_app` force-stops one (its unsaved
state is lost, unlike HOME). Emulators and Wi-Fi devices: [devices.md](devices.md). There are no power, lock or
unlock keys: never try to unlock a phone.
`tap_element` refuses an element under the soft keyboard: hide it with `press_key --key back` first, then tap
again (`scroll_to` doesn't account for the keyboard). `tap` and `swipe` take `--read-back` to compare screenshots from before and after (`screenChanged`,
`changedShare`), which also sees a map or canvas the UI tree doesn't; `false` is reliable, `true` may be a caret
or an animation. Pixel `screenChanged` is not `tap_element`'s, which compares UI trees.

For a WebView, canvas or game with a sparse tree, request `screenshot --annotate`. Optional tuning uses
`screenshot --annotate --annotate-features GREEDY --annotate-threshold 15` (FH or GREEDY, threshold 1–100).
When `annotated` is true and screenResolve is available, use `tap --label "#3"` or
`resolve_screenshot_labels` with up to 50 labels. Unknown labels return null in a batch. Use shotX and
shotY for gestures. Capture again after input, rotation or a session change. If `annotated` is false, the
returned image is a plain adb screenshot. Use `tap --x 100 --y 200`. Take a plain screenshot to seed
`diff_screenshot` because annotation requests leave its baseline unchanged.

`install_apk --strategy auto` tries Android CLI delta install and falls back to adb on failure. Check
`method`, `durationMs` and any `fallbackReason` or `hint`. Use `install_apk --strategy delta` to require
delta or `install_apk --strategy adb` to skip it. Cancelled installs never retry automatically.

Each device tool call is a round trip of hundreds of ms. To reproduce a race that needs inputs close together
(two taps 50 ms apart, a tap then BACK before a delayed job runs), use `run_inputs` with a list of steps
(`tap`, `tap_element`, `key`, `wait`) run in one adb call; from the shell, `run_inputs --steps '<JSON list>'`.
Its elements are found before anything is sent, on the screen as it is then: a `tap_element` step can't aim at
something an earlier step opens (use a `tap` from a screenshot of that screen, or a separate call), nor at one under
the soft keyboard (hide it with `press_key back` in a call before). The real spacing
is the wait plus the cost of each input (tens of ms): read `atMs` / `tookMs` in the result instead of assuming the
waits were exact. If the result has `incomplete`, check the screen before running the sequence again.

# Reproduce an issue and verify a fix end-to-end

1. **Setup**: start a session (`start_session`), then install a freshly built APK with
   `install_apk --apk-path /abs/path/to/app-debug.apk --grant-permissions true`, reset app state with
   `clear_app_data` (restricted to the session's third-party target package), inspect or toggle runtime permissions
   with `list_app_permissions --runtime-only true` and `set_app_permissions`, and jump straight to a screen with
   `open_deep_link --uri lionscope://detail/42`.
2. **Environment & accessibility checks**: switch configuration with `set_orientation --orientation landscape` or
   `set_display_options --dark-mode dark --font-scale 1.5` (dark mode uses `cmd uimode night` where supported); pair with
   `get_activity_instance` and `get_saved_state` to check rotation/state survival. Original values are recorded and
   restored automatically on `stop_session` or anytime via `restore_device_settings`.
3. **Synchronize instead of blind sleeps**: call `mark --label step-1` before an action, then
   `wait_for_network --method POST --path /v1/cart --since-marker step-1` (requires SDK 0.9.0+ with
   `Lionscope.okHttpInterceptor()`), `wait_for_screen --screen DetailActivity` (uses SDK screen data when linked,
   else `dumpsys`), or `wait_for_idle --quiet-ms 500` until the UI settles.
4. **Richer gestures & verification**: use `long_press_element --text Item --duration-ms 1000`, `drag` (by element or
   coordinates, with `--drag-and-drop true` on API 26+), and `pinch --direction out` (needs active mirroring in the
   dashboard on a physical device or emulator). Compare before/after state with `diff_ui_tree` (after `get_ui_tree` or
   `diff_ui_tree --save-only true`), `diff_screenshot` (after `screenshot` or `diff_screenshot --save-only true`), and
   `get_notifications` (session target device and package only, credentials redacted like logcat).

# Repeated runs: "does it fail every time?"

1. `mark --label run-1` (a running session is needed) right before each repetition (`stop_app`, `launch_app`, the
   steps), with a new label per run. Markers are on the clock logcat lines are timed on, so no clock math and no
   `adb logcat -c` (which empties the device's log buffers for every reader).
2. Count each run right after it ends, before the next one: `search_logcat --sinceMarker run-1 --query <text>`
   (`matched`). The log buffer keeps the newest 5000 lines, under a minute for a chatty app, so counting all runs
   at the end undercounts the early ones: `complete: false` in the result says lines of the range were already
   dropped. Crashes are kept for the whole session: `get_crashes --sinceMarker run-1 --untilMarker run-2` works
   at any time. Marking a label again moves it to now; `status` lists the markers, and a new session starts
   without any.
3. With device control, `screenshot` at the same step of each run: `blank` says the screen is one colour (a video
   area that stayed black, with only status bar icons on top); `nonBlackRatio` and `meanLuminance` say how much
   of it is lit. A secure window (FLAG_SECURE, DRM-protected video) is captured black even while it plays.

# Restore bugs (state lost after the app comes back)

Reproduce the three cases in turn, each time entering the state (type in the form), leaving, and coming back:

1. Background: `press_key home`, then `bring_to_front --package-name <pkg>` (the task as Recents brings it back;
   not `launch_app`, whose `am start -n` can start the launcher activity on top). Nothing is recreated:
   `get_activity_instance` before and after gives the same `instanceId` (`recreated: false`).
2. Activity destroyed: `set_dont_keep_activities --enabled true`, then leave (HOME, or open the next screen) and
   come back (`bring_to_front`, or back from the next screen): `recreated: true`, `processRestarted: false`. Tell
   the user it is on (it affects every app), and `set_dont_keep_activities --enabled false` when you are done
   (Lionscope also puts it back when the session stops or Lionscope stops).
3. Process death: `simulate_process_death --package-name <pkg>` kills the backgrounded process keeping its task and
   reopens it (`oldPid`, `newPid`, `topActivity`; check `killed`, `resumed`, and that `topActivity` is the screen
   you left; `resumed: false` usually means a crash while restoring: `get_crashes`): `recreated: true`,
   `processRestarted: true`.

Call `get_activity_instance --package-name <pkg>` right before leaving and right after returning (it compares with
its previous call), then read the field back (`get_ui_tree`) to see whether the state survived. `stop_app` is not
a restore case: a force-stop discards the saved state.
