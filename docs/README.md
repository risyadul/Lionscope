<!-- docs:added -->

# Lionscope docs

Start with the [README](../README.md): what Lionscope is, requirements, quick start and adding the SDK.

| Page                                                                                  | What's in it                                                                       |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [What the dashboard shows](dashboard.md)                                              | The page, its six workspaces, the panels and where each figure comes from          |
| [Finding the line that blocks the main thread](features/stalls.md)                    | Main-thread stalls, their lines and origins, StrictMode, RxJava tracking           |
| [Layouts: what inflating XML costs](features/layouts.md)                              | Inflation timing per layout                                                        |
| [App startup: cold, warm and hot TTID and TTFD](features/startup.md)                  | Cold/warm/hot launch timings, SDK phase breakdown, stalls/inflates during startup  |
| [System traces (Perfetto)](features/system-trace.md)                                  | Bounded Perfetto capture on API 29+, `traced` checks and `trace_processor` setup   |
| [Profiling reports: snapshot format, bounds, and privacy](features/reports.md)        | Versioned `ReportSnapshotV1` schema, stream/retention caps, and privacy defaults   |
| [Layout Inspector: pick a view, see where it came from](features/layout-inspector.md) | The view tree, layout sources and owners, Compose, editing views live              |
| [Network: requests and mocks](features/network.md)                                    | The OkHttp interceptor, the Network tab, mock rules                                |
| [Saved state: what makes it too large](features/saved-state.md)                       | `TransactionTooLargeException` and each Activity's saved-state size                |
| [Operating a device](features/device.md)                                              | Emulators (also headless) and USB devices in the Device column                     |
| [Changing the device's location](features/location.md)                                | Moving a device on a map, and how its real location comes back                     |
| [Storage: reading and editing app data live](features/storage.md)                     | SharedPreferences, Room row editing and a SQL Query console                        |
| [The SDK](sdk.md)                                                                     | Screen names, Navigation Compose, Network, release builds, cost when not connected |
| [Use with AI agents](agents.md)                                                       | MCP and shell setup per client, the tools, the agent skill, safety notes           |
| [Architecture](architecture.md)                                                       | How the server, dashboard, SDK and protocol fit together                           |
| [Security model](security.md)                                                         | What the server accepts and what reaches an agent                                  |
| [Known limitations](limitations.md)                                                   | What Lionscope doesn't see or do                                                   |
| [Configuration](configuration.md)                                                     | Flags and environment variables                                                    |
| [Development](development.md)                                                         | Building and testing from source                                                   |

<!-- /docs:added -->

Release maintenance: [procedure](releasing.md), [0.14.0 notes](releases/0.14.0.md) and [0.13.0 notes](releases/0.13.0.md).
