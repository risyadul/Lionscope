#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

mod demo;
mod device;
mod inspector;
mod library;
mod panels;
mod shell;
mod storage;
mod telemetry;
mod transport;
mod ui;
#[cfg(feature = "visual-checks")]
mod visual;
mod workspace;
use gpui::{prelude::*, *};
use lionscope_core::client::Host;
use std::path::PathBuf;
use ui::Icons;
use workspace::{Page, Workspace};

actions!(
    lionscope,
    [
        Quit,
        CloseWindow,
        OpenFile,
        ChooseTarget,
        ShowPerformance,
        ShowVisits,
        ShowLogs,
        ShowNetwork,
        ShowInspector,
        ShowReports,
        ShowArtifacts,
        ToggleMirror,
        ToggleFreeze,
        Search,
        FocusNext,
        FocusPrev
    ]
);

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum Source {
    #[default]
    Server,
    Direct,
    Demo,
}

#[derive(Default)]
struct Options {
    host: Host,
    source: Source,
    file: Option<PathBuf>,
}

impl Options {
    fn parse() -> std::result::Result<Self, String> {
        let mut options = Self {
            host: Host::from_env().map_err(|e| e.to_string())?,
            ..Self::default()
        };
        let mut args = std::env::args_os().skip(1);
        while let Some(arg) = args.next() {
            match arg.to_str() {
                Some("--port") => {
                    let port = args
                        .next()
                        .and_then(|v| v.to_str()?.parse().ok())
                        .ok_or("Expected --port 1…65535")?;
                    options.host = Host::new(port).map_err(|e| e.to_string())?;
                }
                Some("--demo" | "--adb-only") if options.source != Source::Server => {
                    return Err("Choose either --demo or --adb-only.".into());
                }
                Some("--demo") => options.source = Source::Demo,
                Some("--adb-only") => options.source = Source::Direct,
                Some("-h" | "--help") => {
                    println!("lionscope-desktop [--port PORT] [--demo|--adb-only] [FILE]");
                    std::process::exit(0);
                }
                Some(s) if s.starts_with("-psn_") => {}
                Some(s) if s.starts_with('-') => return Err(format!("Unknown option {s}")),
                _ if options.file.is_none() => options.file = Some(PathBuf::from(arg)),
                _ => return Err("Open one artifact at a time.".into()),
            }
        }
        Ok(options)
    }
}

fn main() {
    let options = Options::parse().unwrap_or_else(|err| {
        eprintln!("{err}");
        std::process::exit(2)
    });
    gpui_platform::application()
        .with_assets(Icons)
        .run(move |cx: &mut App| {
            cx.on_action(|_: &Quit, cx| cx.quit());
            cx.bind_keys([
                KeyBinding::new("cmd-q", Quit, None),
                KeyBinding::new("cmd-w", CloseWindow, None),
                KeyBinding::new("cmd-o", OpenFile, None),
                KeyBinding::new("cmd-k", ChooseTarget, None),
                KeyBinding::new("cmd-1", ShowPerformance, None),
                KeyBinding::new("cmd-2", ShowVisits, None),
                KeyBinding::new("cmd-3", ShowLogs, None),
                KeyBinding::new("cmd-4", ShowNetwork, None),
                KeyBinding::new("cmd-5", ShowInspector, None),
                KeyBinding::new("cmd-6", ShowReports, None),
                KeyBinding::new("cmd-7", ShowArtifacts, None),
                KeyBinding::new("cmd-m", ToggleMirror, None),
                KeyBinding::new("cmd-f", Search, None),
                KeyBinding::new("cmd-shift-p", ToggleFreeze, None),
                KeyBinding::new("tab", FocusNext, None),
                KeyBinding::new("shift-tab", FocusPrev, None),
            ]);
            cx.set_menus([
                Menu::new("Lionscope").items([MenuItem::action("Quit Lionscope", Quit)]),
                Menu::new("File").items([
                    MenuItem::action("Open artifact…", OpenFile),
                    MenuItem::action("Choose target…", ChooseTarget),
                    MenuItem::separator(),
                    MenuItem::action("Close Window", CloseWindow),
                ]),
                Menu::new("View").items([
                    MenuItem::action("Performance", ShowPerformance),
                    MenuItem::action("Screen visits", ShowVisits),
                    MenuItem::action("Logcat", ShowLogs),
                    MenuItem::action("Network", ShowNetwork),
                    MenuItem::action("Layout Inspector", ShowInspector),
                    MenuItem::action("Reports", ShowReports),
                    MenuItem::action("Artifacts", ShowArtifacts),
                    MenuItem::separator(),
                    MenuItem::action("Find", Search),
                    MenuItem::action("Toggle device mirror", ToggleMirror),
                    MenuItem::action("Freeze or resume view", ToggleFreeze),
                ]),
            ]);
            cx.on_window_closed(|cx, _| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            let bounds = Bounds::centered(None, size(px(1360.), px(850.)), cx);
            let mac = cfg!(target_os = "macos");
            let focus = std::env::var_os("LIONSCOPE_BACKGROUND").is_none();
            cx.open_window(
                WindowOptions {
                    focus,
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    window_min_size: Some(size(px(900.), px(620.))),
                    titlebar: Some(TitlebarOptions {
                        title: Some("Lionscope".into()),
                        appears_transparent: mac,
                        traffic_light_position: mac.then_some(point(px(17.), px(19.))),
                    }),
                    ..Default::default()
                },
                move |window, cx| cx.new(|cx| Workspace::new(options, window, cx)),
            )
            .detach_and_log_err(cx);
            if focus {
                cx.activate(true);
            }
        });
}
