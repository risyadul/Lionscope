use crate::{ui::*, workspace::Dialog, *};
impl Workspace {
    fn sidebar(&self, width: f32, cx: &mut Cx) -> Div {
        let narrow = width < 100.;
        let mut panel = col()
            .w(px(width))
            .h_full()
            .bg(rgb(SIDE))
            .border_r_1()
            .border_color(rgb(LINE))
            .flex_shrink_0()
            .px(px(10.))
            .pt(px(16.))
            .pb(px(12.))
            .gap(px(3.));
        for (index, page) in Page::ALL.into_iter().enumerate() {
            if !self.available(page) {
                continue;
            }
            if matches!(index, 0 | 5 | 7) || (self.direct() && page == Page::Artifacts) {
                let section = match index {
                    0 => "Profiling",
                    5 => "Inspect",
                    _ => "Library",
                };
                if narrow {
                    if index > 0 {
                        panel = panel.child(div().my(px(8.)).child(rule()))
                    }
                } else {
                    panel = panel.child(
                        strong(section, 11., QUIET)
                            .ml(px(11.))
                            .mb(px(5.))
                            .mt(px(if index == 0 { 2. } else { 19. })),
                    );
                }
            }
            let active = self.page == page;
            let color = if active { BLUE } else { SUB };
            panel = panel.child(
                target(("nav", index), page.title(), cx, move |s, _, cx| {
                    s.show(page, cx)
                })
                .w_full()
                .h(px(34.))
                .rounded(px(7.))
                .px(px(10.))
                .gap(px(10.))
                .when(narrow, |el| el.justify_center())
                .when(active, |el| el.bg(rgb(TINT)))
                .when(!active, |el| el.hover(|el| el.bg(rgb(LINE))))
                .child(icon(page.icon(), 16., color))
                .when(!narrow, |el| {
                    el.child(
                        text(page.title(), 13., if active { BLUE } else { TEXT }).font_weight(
                            if active {
                                FontWeight::SEMIBOLD
                            } else {
                                FontWeight::MEDIUM
                            },
                        ),
                    )
                }),
            );
        }
        panel = panel.child(spacer());
        if self.example() {
            panel = panel.child(
                target("leave-example", "Return to server", cx, |s, _, cx| {
                    s.change_source(Source::Server, cx)
                })
                .gap(px(8.))
                .p(px(9.))
                .rounded(px(6.))
                .hover(|e| e.bg(rgb(LINE)))
                .child(icon("arrow-left", 16., BLUE))
                .when(!narrow, |e| e.child(strong("Exit example", 12., BLUE))),
            );
        } else if self.direct() {
            if !self.live.session.active() && self.pending.is_none() {
                panel = panel.child(
                    target("use-server", "Switch to server", cx, |s, _, cx| {
                        s.change_source(Source::Server, cx)
                    })
                    .gap(px(8.))
                    .p(px(9.))
                    .rounded(px(6.))
                    .hover(|e| e.bg(rgb(LINE)))
                    .child(icon("arrow-left", 16., BLUE))
                    .when(!narrow, |e| e.child(strong("Use local server", 12., BLUE))),
                );
            }
        } else if self.connected() {
            panel = panel.child(
                target("web", "Open web dashboard", cx, |s, _, cx| {
                    cx.open_url(&s.host.origin())
                })
                .gap(px(8.))
                .p(px(9.))
                .rounded(px(6.))
                .hover(|e| e.bg(rgb(LINE)))
                .child(icon("external-link", 15., SUB))
                .when(!narrow, |e| e.child(text("Web dashboard", 12., SUB))),
            );
        }
        panel.child(rule()).child(
            row()
                .px(px(10.))
                .pt(px(10.))
                .gap(px(8.))
                .when(narrow, |e| e.justify_center())
                .child(dot(if self.example() {
                    ORANGE
                } else if self.connected() {
                    TEAL
                } else {
                    QUIET
                }))
                .when(!narrow, |e| {
                    e.child(text(
                        if self.example() {
                            "Example data".to_string()
                        } else if self.direct() {
                            "Direct ADB".into()
                        } else if self.connected() {
                            format!("Server · :{}", self.host.port())
                        } else {
                            format!("Offline · :{}", self.host.port())
                        },
                        12.,
                        SUB,
                    ))
                }),
        )
    }

    fn toolbar(&self, cx: &mut Cx) -> Div {
        let session = &self.live.session;
        let running = session.active();
        let model = self
            .live
            .devices
            .iter()
            .find(|d| Some(&d.serial) == session.serial.as_ref())
            .and_then(|d| d.model.as_ref())
            .or(session.serial.as_ref());
        let mut bar = row()
            .h(px(54.))
            .w_full()
            .flex_shrink_0()
            .bg(rgb(PAPER))
            .px(px(14.))
            .gap(px(8.))
            .border_b_1()
            .border_color(rgb(LINE))
            .when(cfg!(target_os = "macos"), |e| e.pl(px(86.)))
            .child(
                row()
                    .gap(px(8.))
                    .flex_shrink_0()
                    .child(
                        row()
                            .justify_center()
                            .size(px(25.))
                            .rounded(px(7.))
                            .bg(rgb(INK))
                            .child(icon("activity", 18., 0x87ebd2)),
                    )
                    .child(strong("Lionscope", 16., TEXT)),
            )
            .child(div().mx(px(9.)).h(px(20.)).w_px().bg(rgb(LINE)))
            .child(tool(
                "collapse",
                "Toggle sidebar",
                "panel-left",
                cx,
                |s, _, _| s.compact = !s.compact,
            ));
        if self.example() {
            return bar
                .child(icon("smartphone", 15., SUB))
                .child(text("Example device", 13., SUB))
                .child(icon("chevron-right", 13., QUIET))
                .child(strong("com.example.shop", 13., TEXT))
                .child(spacer())
                .child(strong("Example data", 12., ORANGE))
                .child(action(
                    "back-live",
                    "Exit example",
                    "arrow-left",
                    cx,
                    |s, _, cx| s.change_source(Source::Server, cx),
                ));
        }
        if !self.connected() {
            return bar.child(spacer()).child(action(
                "offline-open",
                "Open artifact",
                "folder-open",
                cx,
                |s, _, cx| s.choose_file(cx),
            ));
        }
        let packages = session
            .package_name
            .clone()
            .unwrap_or_else(|| "Choose an app".into());
        if running {
            bar = bar.child(
                row()
                    .gap(px(7.))
                    .overflow_hidden()
                    .child(icon("smartphone", 16., SUB))
                    .child(
                        text(model.map_or("Device", |m| m).to_string(), 13., SUB).max_w(px(176.)),
                    )
                    .child(icon("chevron-right", 14., QUIET))
                    .child(strong(packages, 13., TEXT).text_ellipsis_start()),
            );
        } else {
            bar = bar.child(
                target("picker", "Choose target", cx, |s, _, _| s.choose_target())
                    .gap(px(6.))
                    .h(px(30.))
                    .px(px(8.))
                    .rounded(px(6.))
                    .hover(|e| e.bg(rgb(SIDE)))
                    .child(icon("smartphone", 16., SUB))
                    .child(strong(packages, 13., TEXT))
                    .child(icon("chevrons-up-down", 14., QUIET)),
            );
        }
        bar = bar.child(spacer());
        if self.pending.is_some() {
            bar = bar.child(text("Waiting for server…", 12., SUB));
        } else if running {
            bar = bar
                .child(row().gap_2().mx(px(8.)).child(dot(TEAL)).child(strong(
                    if session.status == "running" {
                        "Live"
                    } else {
                        "Waiting"
                    },
                    12.,
                    TEAL,
                )))
                .child(
                    target("stop-session", "Stop profiling", cx, |s, _, _| {
                        s.dialog = Some(Dialog::Stop)
                    })
                    .flex_shrink_0()
                    .h(px(30.))
                    .gap(px(7.))
                    .px(px(10.))
                    .rounded(px(7.))
                    .bg(rgb(0xffefec))
                    .hover(|e| e.bg(rgb(0xffdfdb)))
                    .child(div().size(px(9.)).rounded(px(2.)).bg(rgb(RED)))
                    .child(strong("Stop", 12., RED)),
                );
        } else {
            bar = bar.child(primary(
                "pick-button",
                "Profile app",
                "play",
                cx,
                |s, _, _| s.choose_target(),
            ));
        }
        if session.serial.is_some() && !self.direct() {
            bar = bar.child(action(
                "mirror-toggle",
                if self.mirror.is_some() {
                    "Hide mirror"
                } else {
                    "Mirror"
                },
                "panel-right",
                cx,
                |s, w, cx| s.toggle_mirror(w, cx),
            ));
        }
        bar
    }

    fn offline_view(&self, cx: &mut Cx) -> Div {
        let (heading, subtitle) = if self.offline.is_some() {
            (
                "Connect to Lionscope",
                format!(
                    "No compatible server is connected on port {}. Start one here or use the CLI.",
                    self.host.port()
                ),
            )
        } else {
            (
                "Connecting…",
                format!("Looking for the local server on port {}.", self.host.port()),
            )
        };
        col()
            .flex_1()
            .justify_center()
            .items_center()
            .gap(px(14.))
            .child(
                row()
                    .size(px(58.))
                    .justify_center()
                    .rounded(px(16.))
                    .bg(rgb(INK))
                    .child(icon("activity", 38., 0x87ebd2)),
            )
            .child(strong(heading, 24., TEXT))
            .child(text(subtitle, 13., SUB))
            .child(
                row()
                    .gap(px(10.))
                    .mt(px(8.))
                    .child(primary(
                        "launch",
                        if self.starting {
                            "Starting…"
                        } else {
                            "Start local server"
                        },
                        "play",
                        cx,
                        |s, _, cx| s.start_server(cx),
                    ))
                    .child(action(
                        "direct-start",
                        "Direct ADB",
                        "smartphone",
                        cx,
                        |s, _, cx| s.change_source(Source::Direct, cx),
                    ))
                    .child(action(
                        "reconnect",
                        "Reconnect",
                        "refresh-cw",
                        cx,
                        |s, _, _| {
                            s.connect();
                        },
                    )),
            )
            .child(
                target("example", "Explore example", cx, |s, _, cx| s.load_demo(cx))
                    .mt(px(6.))
                    .child(strong("Explore example data", 13., BLUE)),
            )
    }

    fn welcome(&self, cx: &mut Cx) -> Div {
        let count = self
            .live
            .devices
            .iter()
            .filter(|d| d.state == "device")
            .count();
        col()
            .flex_1()
            .justify_center()
            .items_center()
            .gap(px(12.))
            .child(icon("smartphone", 36., BLUE))
            .child(strong(
                if count == 0 {
                    "Connect a device"
                } else {
                    "Choose an app to profile"
                },
                23.,
                TEXT,
            ))
            .child(text(
                if count == 0 {
                    "Start an emulator or connect an Android device with USB debugging."
                } else {
                    if self.direct() {
                        "Direct ADB keeps CPU, memory, frames and Logcat in this window."
                    } else {
                        "Select a connected device and app to start recording."
                    }
                },
                13.,
                SUB,
            ))
            .child(primary(
                "welcome-pick",
                "Choose target",
                "smartphone",
                cx,
                |s, _, _| s.choose_target(),
            ))
            .child(
                target("welcome-demo", "Explore example data", cx, |s, _, cx| {
                    s.load_demo(cx)
                })
                .mt(px(6.))
                .child(strong("Explore example data", 13., BLUE)),
            )
    }

    pub fn search(&self, hint: &'static str, cx: &mut Cx) -> Stateful<Div> {
        let value = if self.filter.is_empty() {
            hint.to_string()
        } else {
            self.filter.clone()
        };
        target("filter", hint, cx, |s, w, cx| {
            s.typing = true;
            s.focus.focus(w, cx);
        })
        .role(Role::TextInput)
        .min_w(px(135.))
        .h(px(30.))
        .bg(rgb(if self.typing { PAPER } else { SOFT }))
        .border_1()
        .border_color(rgb(if self.typing { BLUE } else { LINE }))
        .rounded(px(7.))
        .px(px(9.))
        .gap(px(7.))
        .child(icon("search", 14., QUIET))
        .child(
            text(
                value,
                12.,
                if self.filter.is_empty() { QUIET } else { TEXT },
            )
            .text_ellipsis_start()
            .flex_1(),
        )
        .when(!self.filter.is_empty(), |e| {
            e.child(
                tool("clear", "Clear search", "x", cx, |s, _, _| {
                    s.filter.clear();
                    s.typing = false;
                })
                .size(px(20.)),
            )
        })
    }

    fn dismiss(&mut self) {
        self.dialog = None;
        self.typing = false;
        self.filter.clear();
    }

    fn dialog_view(&self, dialog: Dialog, cx: &mut Cx) -> Stateful<Div> {
        let stop = dialog == Dialog::Stop;
        let mut content = col()
            .id("sheet")
            .occlude()
            .w(px(if stop { 456. } else { 720. }))
            .bg(rgb(PAPER))
            .rounded(px(14.))
            .shadow_xl()
            .overflow_hidden()
            .on_mouse_down_out(cx.listener(|s, _, _, cx| {
                s.dismiss();
                cx.notify();
            }))
            .child(
                row()
                    .px(px(20.))
                    .h(px(56.))
                    .child(strong(
                        if stop {
                            "Stop profiling?"
                        } else {
                            "Profile an app"
                        },
                        17.,
                        TEXT,
                    ))
                    .child(spacer())
                    .child(tool("close-sheet", "Close", "x", cx, |s, _, _| s.dismiss())),
            )
            .child(rule());
        if stop {
            content=content.child(col().p(px(20.)).gap(px(8.))
                .child(strong(self.live.session.package_name.clone().unwrap_or_default(),13.,TEXT))
                .child(div().text_color(rgb(SUB)).child(if self.direct(){"This stops the private ADB capture. The samples remain in this window until you start another session or switch modes."}else{"This stops the shared session for the CLI, dashboard and agents. You can still review its recorded data."})))
                .child(row().p(px(16.)).justify_end().gap(px(8.)).child(action("cancel-stop","Cancel","",cx,|s,_,_|s.dismiss()))
                    .child(target("confirm-stop","Stop profiling",cx,|s,_,_|s.stop())
                    .h(px(32.)).px(px(13.)).rounded(px(7.)).bg(rgb(RED)).hover(|e|e.bg(rgb(0xb32f2f)))
                    .child(strong("Stop profiling",13.,PAPER))));
        } else {
            let mut devices = col()
                .w(px(222.))
                .h_full()
                .bg(rgb(SOFT))
                .border_r_1()
                .border_color(rgb(LINE))
                .p(px(12.))
                .gap(px(6.))
                .child(
                    row()
                        .child(strong("Devices", 12., SUB))
                        .child(spacer())
                        .child(tool(
                            "refresh-device",
                            "Refresh devices",
                            "refresh-cw",
                            cx,
                            |s, _, _| s.choose_target(),
                        )),
                );
            let mut list = col()
                .flex_1()
                .id("device-list")
                .overflow_y_scroll()
                .gap(px(4.));
            for (i, device) in self.live.devices.iter().enumerate() {
                let serial = device.serial.clone();
                let selected = self.live.app_target.as_ref() == Some(&serial);
                let ready = device.state == "device";
                let model = device.model.clone().unwrap_or_else(|| serial.clone());
                let name = if ready {
                    serial.clone()
                } else {
                    device.state.clone()
                };
                list = list.child(
                    target(("device", i), model.clone(), cx, move |s, _, _| {
                        if ready {
                            s.list_apps(serial.clone());
                        }
                    })
                    .gap(px(8.))
                    .px(px(10.))
                    .h(px(52.))
                    .flex_shrink_0()
                    .rounded(px(8.))
                    .when(selected, |e| e.bg(rgb(TINT)))
                    .hover(|e| e.bg(rgb(LINE)))
                    .child(dot(if ready { TEAL } else { QUIET }))
                    .child(
                        col()
                            .flex_1()
                            .child(strong(model, 13., TEXT))
                            .child(mono(name, 11., SUB)),
                    ),
                );
            }
            if self.live.devices.is_empty() {
                list = list.child(text("No devices found", 12., QUIET));
            }
            devices = devices.child(list);
            let mut apps = col().flex_1().h_full().p(px(14.)).gap(px(8.)).child(
                row()
                    .gap(px(8.))
                    .child(self.search("Filter by package", cx).flex_1())
                    .child(action(
                        "system",
                        if self.system_apps {
                            "All apps"
                        } else {
                            "User apps"
                        },
                        "",
                        cx,
                        |s, _, _| s.system_apps = !s.system_apps,
                    )),
            );
            if self.live.session.active() {
                apps = apps.child(empty(
                    "activity",
                    "A session is active",
                    "Stop the current session before switching apps.",
                ));
            } else if let Some((serial, _)) = &self.live.apps
                && self.live.app_target.as_ref() == Some(serial)
            {
                let indexes = self.matches_apps();
                let count = indexes.len();
                apps = apps
                    .child(text(
                        match count {
                            0 => "No matching packages. Clear the filter or show all apps."
                                .to_string(),
                            1 => "One app · select it to start profiling".to_string(),
                            _ => format!("{count} apps · select one to start profiling"),
                        },
                        11.,
                        SUB,
                    ))
                    .child(
                        uniform_list(
                            "packages",
                            count,
                            cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                                let Some((serial, apps)) = &s.live.apps else {
                                    return vec![];
                                };
                                range
                                    .filter_map(|i| {
                                        let app = apps.get(*indexes.get(i)?)?;
                                        let package = app.package_name.clone();
                                        let (name, device) = (package.clone(), serial.clone());
                                        Some(
                                            target(
                                                ("package", i),
                                                package.clone(),
                                                cx,
                                                move |s, _, _| {
                                                    s.start(device.clone(), name.clone())
                                                },
                                            )
                                            .w_full()
                                            .h(px(34.))
                                            .px(px(7.))
                                            .gap(px(7.))
                                            .rounded(px(5.))
                                            .hover(|e| e.bg(rgb(TINT)))
                                            .child(dot(if app.pid.is_some() { TEAL } else { LINE }))
                                            .child(mono(package, 12., TEXT).flex_1())
                                            .when_some(app.pid, |e, pid| {
                                                e.child(mono(format!("{pid}"), 11., QUIET))
                                            }),
                                        )
                                    })
                                    .collect()
                            }),
                        )
                        .flex_1()
                        .min_h_0(),
                    );
            } else {
                apps = apps.child(empty(
                    "smartphone",
                    if self.live.app_target.is_some() {
                        "Loading apps…"
                    } else {
                        "Select a device"
                    },
                    "Use Refresh if a device is missing.",
                ));
            }
            content = content.child(row().h(px(386.)).child(devices).child(apps));
            if let Some(error) = &self.notice {
                content = content.child(text(error.clone(), 12., RED).p(px(10.)));
            }
        }
        row()
            .id("veil")
            .absolute()
            .inset_0()
            .bg(rgba(0x101b335c))
            .occlude()
            .justify_center()
            .child(content)
    }

    fn matches_apps(&self) -> Vec<usize> {
        let filter = self.filter.to_lowercase();
        self.live
            .apps
            .as_ref()
            .map(|(_, apps)| {
                apps.iter()
                    .enumerate()
                    .filter_map(|(i, a)| {
                        ((self.system_apps || a.third_party)
                            && a.package_name.to_lowercase().contains(&filter))
                        .then_some(i)
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Cx) {
        let key = &event.keystroke;
        if key.key == "escape" {
            if self.dialog.is_some() {
                self.dismiss();
            } else if self.typing || !self.filter.is_empty() {
                self.typing = false;
                self.filter.clear();
            } else {
                self.selected_log = None;
                self.select_request(None);
                self.notice = None;
            }
            self.focus.focus(window, cx);
            cx.stop_propagation();
            cx.notify();
            return;
        }
        if !self.typing {
            return;
        }
        match key.key.as_str() {
            "backspace" => {
                self.filter.pop();
            }
            "enter" => {
                if self.dialog == Some(Dialog::Targets) {
                    let indices = self.matches_apps();
                    if let [index] = &indices[..]
                        && let Some((serial, apps)) = &self.live.apps
                        && self.live.app_target.as_ref() == Some(serial)
                    {
                        self.start(serial.clone(), apps[*index].package_name.clone());
                    }
                } else {
                    self.typing = false;
                }
            }
            "v" if key.modifiers.platform || key.modifiers.control => {
                if let Some(value) = cx.read_from_clipboard().and_then(|c| c.text()) {
                    self.filter.extend(
                        value
                            .chars()
                            .filter(|c| !c.is_control())
                            .take(128usize.saturating_sub(self.filter.chars().count())),
                    );
                }
            }
            _ if !key.modifiers.platform && !key.modifiers.control => {
                if let Some(value) = &key.key_char
                    && self.filter.chars().count() < 128
                {
                    self.filter
                        .extend(value.chars().filter(|c| !c.is_control()).take(1));
                }
            }
            _ => return,
        }
        cx.stop_propagation();
        cx.notify();
    }
}

impl Render for Workspace {
    fn render(&mut self, window: &mut Window, cx: &mut Cx) -> impl IntoElement {
        let width = f32::from(window.viewport_size().width);
        let nav = if self.compact || width < 1120. {
            58.
        } else {
            182.
        };
        let mirror = if self.mirror.is_some() {
            (width * 0.22).clamp(224., 336.)
        } else {
            0.
        };
        let available = width - nav - mirror;
        let mut content = col().flex_1().h_full().bg(rgb(PAPER)).overflow_hidden();
        if let Some(note) = self.notice.as_ref().or(self.live.session.error.as_ref()) {
            content = content.child(
                row()
                    .h(px(36.))
                    .px(px(16.))
                    .bg(rgb(0xfff4dc))
                    .flex_shrink_0()
                    .child(text(note.clone(), 12., TEXT).flex_1())
                    .child(tool("dismiss-note", "Dismiss", "x", cx, |s, _, _| {
                        s.notice = None;
                        s.live.session.error = None;
                    })),
            );
        }
        let panel = if self.page == Page::Artifacts {
            self.artifacts(cx)
        } else if !self.example() && !self.connected() {
            self.offline_view(cx)
        } else if self.page == Page::Reports {
            self.report_panel(cx)
        } else if self.live.session.started_at.is_none() {
            self.welcome(cx)
        } else {
            match self.page {
                Page::Performance => self.performance(available, window, cx),
                Page::Visits => self.waterfall(available, cx),
                Page::Storage => self.storage(available, cx),
                _ => self.table_panel(available, window, cx),
            }
        };
        let body = row()
            .flex_1()
            .min_h_0()
            .child(self.sidebar(nav, cx))
            .child(content.child(panel))
            .when(self.mirror.is_some(), |e| {
                e.child(self.device(mirror, window, cx))
            });
        let mut root = col()
            .relative()
            .size_full()
            .bg(rgb(PAPER))
            .font_family(".SystemUIFont")
            .text_size(px(13.))
            .line_height(px(18.))
            .text_color(rgb(TEXT))
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key))
            .on_action(|_: &CloseWindow, w, _| w.remove_window())
            .on_action(cx.listener(|s, _: &OpenFile, _, cx| s.choose_file(cx)))
            .on_action(cx.listener(|s, _: &ChooseTarget, _, cx| {
                s.choose_target();
                cx.notify();
            }))
            .on_action(cx.listener(|s, _: &ToggleMirror, w, cx| {
                s.toggle_mirror(w, cx);
                cx.notify();
            }))
            .on_action(cx.listener(|s, _: &ToggleFreeze, _, cx| {
                s.freeze();
                cx.notify();
            }))
            .on_action(cx.listener(|s, _: &Search, w, cx| {
                if s.page.searchable() || s.dialog == Some(Dialog::Targets) {
                    s.focus.focus(w, cx);
                    s.typing = true;
                    cx.notify();
                }
            }))
            .on_action(|_: &FocusNext, w, cx| w.focus_next(cx))
            .on_action(|_: &FocusPrev, w, cx| w.focus_prev(cx))
            .on_drop(cx.listener(|s, paths: &ExternalPaths, _, cx| {
                if let [file] = paths.paths() {
                    s.open_artifact(file.clone(), cx);
                } else {
                    s.notice = Some("Drop a single file.".into());
                }
                cx.notify();
            }));
        macro_rules! navigate {
            ($action:ty,$page:expr) => {
                root = root.on_action(cx.listener(|s, _: &$action, _, cx| {
                    s.show($page, cx);
                    cx.notify();
                }));
            };
        }
        navigate!(ShowPerformance, Page::Performance);
        navigate!(ShowVisits, Page::Visits);
        navigate!(ShowLogs, Page::Logs);
        navigate!(ShowNetwork, Page::Network);
        navigate!(ShowInspector, Page::Inspector);
        navigate!(ShowReports, Page::Reports);
        navigate!(ShowArtifacts, Page::Artifacts);
        root.child(self.toolbar(cx))
            .child(body)
            .when_some(self.dialog, |e, dialog| {
                e.child(self.dialog_view(dialog, cx))
            })
    }
}
