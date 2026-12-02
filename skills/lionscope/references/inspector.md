# Layout Inspector: what a view is, where it comes from, and live edits

The Inspector needs the debug SDK and an active session. Live edits apply to Views only, not composables.

# "What is this view?" / the element the user picked

1. `get_inspector_selection`: the view or composable the user selected in the dashboard's Inspector, with its
   attributes, the XML layout and line it was inflated from (or a composable's Kotlin call site), its owning
   Fragment and a crop of it.
2. To point at something yourself: `inspect_screen` (device control) takes a new snapshot (it replaces the one
   the user sees: read the selection first), then `select_inspector_node --nodeId <id>` highlights it for them.
3. To try a fix live on a **View** (not a composable), during a session and on a snapshot taken after
   `start_session` (take a fresh `inspect_screen` if needed): `set_view_property --nodeId <id> --property <name> --value <v>`.
   Properties: padding and margins, `layoutWidth` / `layoutHeight` (`match_parent`, `wrap_content` or `"200px"`),
   visibility, alpha, enabled, translation, elevation, `backgroundColor` / `textColor` (`#RRGGBB` or
   `#AARRGGBB`), text and text size. Use `--json` for a four-side `padding` array or for a text like `42`.
   `revert_view_properties` undoes edits (without arguments, all of them). Edits are temporary; tell the user
   which file and line to change for real.

## View hierarchy cost per screen

`get_view_tree` returns the latest hierarchy snapshot the SDK took of each screen (once per screen visit, after
its first frame): total views and view groups, depth, the path to the deepest view and the most frequent view
classes. `get_view_tree --screen <name>` narrows it to one screen (names as `get_screens` reports them). Use it
with `get_layouts` when a screen inflates slowly or measures and lays out for long: a deep or very wide tree is
the usual cause. It needs no device control.
