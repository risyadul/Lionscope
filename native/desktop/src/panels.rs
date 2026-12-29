//! Bounded lists render visible rows only. Selecting a log keeps its original text, even
//! when newer entries arrive. All copy / inspector changes are explicit user actions.
use crate::{Page, Workspace, ui::*};
use gpui::{prelude::*, *};
use lionscope_core::live::{Command, Log, Node, Request};

fn match_log(log: &Log, needle: &str, warnings: bool) -> bool {
    (!warnings || matches!(log.level.as_str(), "W" | "E" | "F"))
        && (needle.is_empty()
            || log.tag.to_lowercase().contains(needle)
            || log.message.to_lowercase().contains(needle))
}
fn log_color(level: &str) -> u32 {
    match level {
        "E" | "F" => RED,
        "W" => ORANGE,
        "I" => TEAL,
        _ => QUIET,
    }
}
fn request_color(req: &Request) -> u32 {
    match req.status {
        Some(200..=299) => TEAL,
        Some(400..) => RED,
        None if req.state == "failed" => RED,
        _ => SUB,
    }
}
fn node_name(node: &Node) -> String {
    node.class_name
        .rsplit('.')
        .next()
        .unwrap_or(&node.class_name)
        .to_string()
}

pub fn detail(
    title: impl Into<SharedString>,
    close: impl Fn(&mut Workspace) + 'static,
    cx: &mut Cx,
) -> Div {
    col()
        .border_t_1()
        .border_color(rgb(LINE))
        .bg(rgb(SOFT))
        .px(px(21.))
        .py(px(10.))
        .gap(px(7.))
        .flex_shrink_0()
        .child(
            row()
                .gap(px(7.))
                .child(strong(title, 13., TEXT).flex_1())
                .child(tool(
                    "close-detail",
                    "Close details",
                    "x",
                    cx,
                    move |s, _, _| close(s),
                )),
        )
}

fn copy(value: String, cx: &mut Cx) -> Stateful<Div> {
    action("copy", "Copy", "copy", cx, move |_, _, cx| {
        cx.write_to_clipboard(ClipboardItem::new_string(value.clone()))
    })
}

pub fn wrapped(value: String) -> Div {
    div()
        .w_full()
        .font_family(MONO)
        .text_size(px(12.))
        .line_height(px(19.))
        .text_color(rgb(SUB))
        .child(value)
}

impl Workspace {
    pub fn table_panel(&self, cx: &mut Cx) -> Div {
        let mut head = row()
            .gap(px(9.))
            .h(px(68.))
            .flex_shrink_0()
            .px(px(22.))
            .child(self.heading(self.page.title()))
            .child(spacer());
        if self.page == Page::Logs {
            head = head.child(action(
                "warnings-only",
                if self.warnings_only {
                    "Warnings +"
                } else {
                    "All levels"
                },
                "",
                cx,
                |s, _, _| s.warnings_only = !s.warnings_only,
            ));
        }
        if self.page.searchable() {
            head = head.child(
                self.search(
                    match self.page {
                        Page::Logs => "Filter tag or message",
                        Page::Inspector => "Find view or text",
                        _ => "Filter requests",
                    },
                    cx,
                )
                .w(px(196.)),
            );
        }
        if self.page == Page::Inspector && self.connected() {
            head = head.child(primary("inspect", "Capture", "camera", cx, |s, _, _| {
                if let Some(serial) = s.live.session.serial.clone() {
                    s.send(Command::Inspect { serial });
                }
            }));
        } else if !self.example() && self.page != Page::Inspector {
            head = head.child(action(
                "freeze-list",
                if self.paused.is_none() {
                    "Freeze"
                } else {
                    "Resume"
                },
                "",
                cx,
                |s, _, _| s.freeze(),
            ));
        }
        let table = match self.page {
            Page::Logs => self.logs(false, cx),
            Page::Stalls => self.stalls(false, cx),
            Page::Inspector => self.inspector(cx),
            _ => self.network(cx),
        };
        col()
            .flex_1()
            .child(head)
            .child(rule())
            .child(table)
            .child(self.footer())
    }

    pub fn logs(&self, compact: bool, cx: &mut Cx) -> Div {
        let entries = &self.samples().logs;
        let needle = if compact {
            String::new()
        } else {
            self.filter.to_lowercase()
        };
        let warnings = !compact && self.warnings_only;
        let indices = entries
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(i, l)| match_log(l, &needle, warnings).then_some(i))
            .collect::<Vec<_>>();
        let count = indices.len();
        let mut body = col().flex_1();
        if !compact {
            body = body.child(
                row()
                    .h(px(32.))
                    .px(px(22.))
                    .gap(px(10.))
                    .bg(rgb(SOFT))
                    .flex_shrink_0()
                    .child(text("Time (UTC)", 11., SUB).w(px(100.)))
                    .child(text("Lvl", 11., SUB).w(px(20.)))
                    .child(text("Tag", 11., SUB).w(px(144.)))
                    .child(text("Message", 11., SUB))
                    .child(spacer())
                    .child(mono(format!("{count} of {}", entries.len()), 11., QUIET)),
            );
        }
        if count == 0 {
            body=body.child(empty("logs",if entries.is_empty(){"No log entries"}else{"No matching logs"},"Logcat shows the last 5,000 lines for this process. Clear filters to see all levels."));
        } else {
            body = body.child(
                uniform_list(
                    "logs",
                    count,
                    cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                        range
                            .filter_map(|i| {
                                let log = s.samples().logs.get(*indices.get(i)?)?;
                                let entry = log.clone();
                                let selected = !compact
                                    && s.selected_log.as_ref().is_some_and(|current| {
                                        current.ts == log.ts && current.message == log.message
                                    });
                                Some(
                                    target(("log", i), log.tag.clone(), cx, move |s, _, cx| {
                                        if compact {
                                            s.show(Page::Logs, cx);
                                        }
                                        s.selected_log = Some(entry.clone());
                                    })
                                    .h(px(26.))
                                    .w_full()
                                    .px(px(22.))
                                    .gap(px(10.))
                                    .hover(|e| e.bg(rgb(SIDE)))
                                    .when(selected, |e| e.bg(rgb(TINT)))
                                    .child(mono(clock(log.ts), 11., QUIET).w(px(100.)))
                                    .child(
                                        mono(log.level.clone(), 12., log_color(&log.level))
                                            .w(px(20.))
                                            .font_weight(FontWeight::BOLD),
                                    )
                                    .child(mono(log.tag.clone(), 11., BLUE).w(px(144.)))
                                    .child(mono(log.message.clone(), 12., TEXT).flex_1()),
                                )
                            })
                            .collect()
                    }),
                )
                .min_h_0()
                .flex_1(),
            );
        }
        if !compact && let Some(log) = &self.selected_log {
            let title = format!(
                "{}  ·  {}  ·  PID {}   TID {}",
                log.tag,
                clock(log.ts),
                log.pid,
                log.tid
            );
            body = body.child(
                detail(title, |s| s.selected_log = None, cx).child(
                    row()
                        .gap(px(12.))
                        .items_start()
                        .child(
                            col()
                                .flex_1()
                                .id("full-message")
                                .max_h(px(106.))
                                .overflow_y_scroll()
                                .child(wrapped(log.message.clone())),
                        )
                        .child(copy(log.message.clone(), cx)),
                ),
            );
        }
        body
    }

    pub fn stalls(&self, compact: bool, cx: &mut Cx) -> Div {
        let entries = &self.samples().stalls;
        if entries.is_empty() {
            return empty(
                "clock-3",
                "No stalls recorded",
                "The SDK samples the main thread when it stops responding.",
            );
        }
        let mut body = col().flex_1().child(
            uniform_list(
                "stalls",
                entries.len(),
                cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                    range
                        .filter_map(|i| {
                            let list = &s.samples().stalls;
                            let stall = list.get(list.len().checked_sub(i + 1)?)?;
                            let ts = stall.ts;
                            let top = stall
                                .frames
                                .first()
                                .map(|f| format!("{}.{}", f.class_name, f.method))
                                .unwrap_or_else(|| "No stack available".into());
                            Some(
                                target(("stall", i), top.clone(), cx, move |s, _, cx| {
                                    if compact {
                                        s.show(Page::Stalls, cx);
                                    }
                                    s.selected_stall = Some(ts);
                                })
                                .w_full()
                                .h(px(37.))
                                .px(px(22.))
                                .gap(px(12.))
                                .border_b_1()
                                .border_color(rgb(FAINT))
                                .hover(|e| e.bg(rgb(SOFT)))
                                .when(s.selected_stall == Some(ts), |e| e.bg(rgb(TINT)))
                                .child(mono(clock(ts), 11., QUIET).w(px(96.)))
                                .child(
                                    mono(format_ms(Some(stall.duration_ms)), 12., RED).w(px(84.)),
                                )
                                .child(
                                    strong(
                                        stall
                                            .screen
                                            .clone()
                                            .unwrap_or_else(|| "Unknown screen".into()),
                                        12.,
                                        TEXT,
                                    )
                                    .w(px(126.)),
                                )
                                .child(mono(top, 11., SUB).flex_1())
                                .when(stall.debugger, |e| e.child(text("Debugger", 11., ORANGE))),
                            )
                        })
                        .collect()
                }),
            )
            .min_h_0()
            .flex_1(),
        );
        if !compact
            && let Some(stall) = entries
                .iter()
                .find(|entry| Some(entry.ts) == self.selected_stall)
        {
            let stack = stall
                .frames
                .iter()
                .map(|f| {
                    format!(
                        "{}.{}  ({}:{})",
                        f.class_name,
                        f.method,
                        f.file.as_deref().unwrap_or("?"),
                        f.line.map(|n| n.to_string()).unwrap_or_default()
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            body = body.child(
                detail("Sampled main-thread stack", |s| s.selected_stall = None, cx)
                    .child(
                        col()
                            .id("stack")
                            .max_h(px(186.))
                            .overflow_y_scroll()
                            .child(wrapped(stack.clone())),
                    )
                    .child(copy(stack, cx).max_w(px(96.))),
            );
        }
        body
    }

    fn network(&self, cx: &mut Cx) -> Div {
        let data = &self.samples().http;
        if data.is_empty() {
            return empty(
                "globe",
                "No network requests",
                "HTTP requests appear when the app has the network integration and a verified SDK link.",
            );
        }
        let needle = self.filter.to_lowercase();
        let indices = data
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(i, r)| {
                (needle.is_empty()
                    || r.url.to_lowercase().contains(&needle)
                    || r.method.to_lowercase().contains(&needle)
                    || r.status.is_some_and(|n| n.to_string().contains(&needle)))
                .then_some(i)
            })
            .collect::<Vec<_>>();
        let count = indices.len();
        let mut body = col().flex_1().child(
            row()
                .h(px(34.))
                .flex_shrink_0()
                .px(px(22.))
                .gap(px(10.))
                .bg(rgb(SOFT))
                .child(text("Method", 11., SUB).w(px(64.)))
                .child(text("Status", 11., SUB).w(px(58.)))
                .child(text(format!("Request ({count})"), 11., SUB).flex_1())
                .child(text("Size", 11., SUB).w(px(78.)))
                .child(text("Duration", 11., SUB).w(px(85.))),
        );
        if count == 0 {
            body = body.child(empty(
                "search",
                "No matching requests",
                "Clear the filter to see all requests.",
            ));
        } else {
            body = body.child(
                uniform_list(
                    "requests",
                    count,
                    cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                        range
                            .filter_map(|i| {
                                let r = s.samples().http.get(*indices.get(i)?)?;
                                let id = r.id;
                                Some(
                                    target(
                                        ("request", i),
                                        format!("{} request {id}", r.method),
                                        cx,
                                        move |s, _, _| s.select_request(Some(id)),
                                    )
                                    .w_full()
                                    .h(px(35.))
                                    .px(px(22.))
                                    .gap(px(10.))
                                    .border_b_1()
                                    .border_color(rgb(FAINT))
                                    .when(s.selected_request == Some(id), |e| e.bg(rgb(TINT)))
                                    .hover(|e| e.bg(rgb(SIDE)))
                                    .child(mono(r.method.clone(), 12., BLUE).w(px(64.)))
                                    .child(
                                        mono(
                                            r.status
                                                .map(|v| v.to_string())
                                                .unwrap_or_else(|| r.state.clone()),
                                            12.,
                                            request_color(r),
                                        )
                                        .w(px(58.)),
                                    )
                                    .child(text(r.url.clone(), 12., TEXT).flex_1())
                                    .child(
                                        mono(
                                            r.response_size
                                                .map(bytes)
                                                .unwrap_or_else(|| "—".into()),
                                            11.,
                                            SUB,
                                        )
                                        .w(px(78.)),
                                    )
                                    .child(mono(format_ms(r.duration_ms), 11., SUB).w(px(85.))),
                                )
                            })
                            .collect()
                    }),
                )
                .min_h_0()
                .flex_1(),
            );
        }
        if let Some(request) = data.iter().find(|r| Some(r.id) == self.selected_request) {
            body = body.child(self.exchange_view(request, cx));
        }
        body
    }

    pub fn select_request(&mut self, id: Option<u64>) {
        self.live.network.clear();
        self.selected_request = id;
        self.request_body = false;
    }

    pub fn fetch_request(&mut self) {
        if self.page != Page::Network
            || !self.connected()
            || self.direct()
            || self.live.network.waiting()
        {
            return;
        }
        let Some(item) = self
            .live
            .samples
            .http
            .iter()
            .find(|item| Some(item.id) == self.selected_request)
        else {
            self.notice = Some("This exchange is no longer available.".into());
            return;
        };
        let command = self.live.network.begin(item);
        if !self.send(command) {
            self.live.network.clear();
        }
    }

    fn exchange_view(&self, request: &Request, cx: &mut Cx) -> Div {
        let capture = &self.live.network;
        let mut panel = detail(
            format!(
                "{}  ·  {} UTC  ·  {}",
                request.method,
                clock(request.ts),
                request.screen.as_deref().unwrap_or("No screen")
            ),
            |s| s.select_request(None),
            cx,
        );
        let title = capture.exchange.as_ref().map_or(&request.url, |e| &e.url);
        panel = panel.child(
            row()
                .gap(px(8.))
                .child(
                    col()
                        .flex_1()
                        .id("url")
                        .max_h(px(64.))
                        .overflow_y_scroll()
                        .child(wrapped(title.clone())),
                )
                .child(copy(title.clone(), cx)),
        );
        if let Some(exchange) = &capture.exchange {
            let (headers, body) = if self.request_body {
                (&exchange.request_headers, &exchange.request_body)
            } else {
                (&exchange.response_headers, &exchange.response_body)
            };
            let mut tabs = row().gap(px(10.));
            for (id, label, req) in [
                ("data-request", "Request", true),
                ("data-response", "Response", false),
            ] {
                tabs = tabs.child(
                    target(id, label, cx, move |s, _, _| s.request_body = req)
                        .px(px(9.))
                        .h(px(26.))
                        .rounded(px(5.))
                        .when(self.request_body == req, |e| e.bg(rgb(TINT)))
                        .child(strong(
                            label,
                            12.,
                            if self.request_body == req { BLUE } else { SUB },
                        )),
                );
            }
            panel = panel.child(
                tabs.child(spacer())
                    .child(text(
                        exchange.protocol.clone().unwrap_or_default(),
                        11.,
                        SUB,
                    ))
                    .child(text(
                        if exchange.original_values {
                            "May contain credentials"
                        } else {
                            "Legacy capture"
                        },
                        11.,
                        ORANGE,
                    ))
                    .child(tool(
                        "reload-exchange",
                        "Reload capture",
                        "refresh-cw",
                        cx,
                        |s, _, _| s.fetch_request(),
                    )),
            );
            let mut content = col()
                .id(if self.request_body {
                    "request-data"
                } else {
                    "response-data"
                })
                .max_h(px(180.))
                .overflow_y_scroll()
                .gap(px(7.))
                .p(px(10.))
                .border_1()
                .border_color(rgb(LINE))
                .rounded(px(5.))
                .bg(rgb(PAPER));
            if self.request_body && exchange.request_complete == Some(false) {
                content =
                    content.child(text("Incomplete request capture", 12., ORANGE).flex_shrink_0());
            }
            if !headers.is_empty() {
                let lines = headers
                    .iter()
                    .map(|(key, value)| format!("{key}: {value}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                content = content.child(wrapped(lines).flex_shrink_0()).child(rule());
            }
            if let Some(data) = body {
                let size = data
                    .size
                    .map(bytes)
                    .unwrap_or_else(|| "Unknown size".into());
                let status = if data.truncated { " · truncated" } else { "" };
                content = content.child(
                    strong(
                        format!(
                            "{}  ·  {size}{status}",
                            data.content_type.as_deref().unwrap_or("Body")
                        ),
                        12.,
                        SUB,
                    )
                    .flex_shrink_0(),
                );
                if let Some(value) = &data.text {
                    content = content.child(wrapped(value.clone()).flex_shrink_0());
                } else {
                    content = content.child(
                        text(
                            format!(
                                "Text omitted ({})",
                                data.omitted.as_deref().unwrap_or("not captured")
                            ),
                            12.,
                            QUIET,
                        )
                        .flex_shrink_0(),
                    );
                }
            } else {
                content = content.child(text("No body captured", 12., QUIET).flex_shrink_0());
            }
            panel = panel.child(content);
        } else {
            panel = panel.child(
                row()
                    .gap(px(10.))
                    .when(!self.example(), |el| {
                        el.child(action(
                            "exchange-details",
                            if capture.waiting() {
                                "Loading…"
                            } else {
                                "View capture"
                            },
                            "",
                            cx,
                            |s, _, _| s.fetch_request(),
                        ))
                    })
                    .child(text(
                        if capture.unavailable {
                            "This capture is no longer available."
                        } else {
                            "URLs, headers and bodies may contain credentials."
                        },
                        12.,
                        QUIET,
                    )),
            );
        }
        panel
    }

    fn inspector(&self, cx: &mut Cx) -> Div {
        let Some(snapshot) = self.live.inspection.as_ref() else {
            return empty(
                "scan-line",
                "Capture a view hierarchy",
                "Capture reads the foreground window on the profiled device and replaces the shared Inspector snapshot.",
            );
        };
        let needle = self.filter.to_lowercase();
        let mut depth = std::collections::HashMap::<u32, usize>::new();
        let mut rows = Vec::new();
        for (i, node) in snapshot.nodes.iter().enumerate() {
            let level = node
                .parent
                .and_then(|p| depth.get(&p))
                .map(|n| (*n + 1).min(16))
                .unwrap_or_default();
            depth.insert(node.id, level);
            if needle.is_empty()
                || node.class_name.to_lowercase().contains(&needle)
                || [&node.resource_id, &node.text, &node.content_description]
                    .into_iter()
                    .flatten()
                    .any(|v| v.to_lowercase().contains(&needle))
            {
                rows.push((i, level));
            }
        }
        let mut panel = col().flex_1().child(
            row()
                .h(px(34.))
                .bg(rgb(SOFT))
                .flex_shrink_0()
                .px(px(22.))
                .gap(px(12.))
                .child(strong(format!("{} nodes", rows.len()), 12., TEXT))
                .child(text(snapshot.source.clone(), 12., SUB))
                .when(snapshot.truncated, |e| {
                    e.child(text("Partial tree", 12., ORANGE))
                }),
        );
        if rows.is_empty() {
            panel = panel.child(empty(
                "search",
                "No matching views",
                "Try a class name, resource ID or visible text.",
            ));
        } else {
            panel = panel.child(
                uniform_list(
                    "tree",
                    rows.len(),
                    cx.processor(move |s, range: std::ops::Range<usize>, _, cx| {
                        range
                            .filter_map(|i| {
                                let (index, depth) = *rows.get(i)?;
                                let tree = s.live.inspection.as_ref()?;
                                let node = tree.nodes.get(index)?;
                                let id = node.id;
                                let snap = tree.id.clone();
                                let title = node_name(node);
                                let desc = node
                                    .resource_id
                                    .as_ref()
                                    .or(node.text.as_ref())
                                    .or(node.content_description.as_ref())
                                    .cloned()
                                    .unwrap_or_default();
                                Some(
                                    target(("node", i), title.clone(), cx, move |s, _, _| {
                                        if s.live.inspection.as_ref().is_some_and(|t| t.id == snap)
                                        {
                                            s.selected_node = Some(id);
                                            if s.connected() {
                                                s.send(Command::SelectInspectorNode {
                                                    snapshot_id: snap.clone(),
                                                    node_id: Some(id),
                                                });
                                            }
                                        }
                                    })
                                    .w_full()
                                    .h(px(28.))
                                    .pl(px(20. + depth as f32 * 13.))
                                    .pr(px(18.))
                                    .gap(px(10.))
                                    .when(s.selected_node == Some(id), |e| e.bg(rgb(TINT)))
                                    .hover(|e| e.bg(rgb(SIDE)))
                                    .child(icon(
                                        if node.clickable == Some(true) {
                                            "circle"
                                        } else {
                                            "square"
                                        },
                                        12.,
                                        if node.clickable == Some(true) {
                                            TEAL
                                        } else {
                                            QUIET
                                        },
                                    ))
                                    .child(strong(title, 12., TEXT).max_w(relative(0.52)))
                                    .child(mono(desc, 11., SUB).flex_1())
                                    .child(mono(
                                        format!("#{id}"),
                                        11.,
                                        QUIET,
                                    )),
                                )
                            })
                            .collect()
                    }),
                )
                .min_h_0()
                .flex_1(),
            );
        }
        if let Some(node) = snapshot
            .nodes
            .iter()
            .find(|n| Some(n.id) == self.selected_node)
        {
            let summary = format!(
                "Bounds {:?}    {}    Clickable: {}\nResource: {}\nText: {}\nDescription: {}",
                node.bounds,
                node.visibility,
                node.clickable
                    .map(|b| b.to_string())
                    .unwrap_or_else(|| "—".into()),
                node.resource_id.as_deref().unwrap_or("—"),
                node.text.as_deref().unwrap_or("—"),
                node.content_description.as_deref().unwrap_or("—")
            );
            panel = panel.child(
                detail(node.class_name.clone(), |s| s.selected_node = None, cx).child(
                    col()
                        .id("node-info")
                        .max_h(px(128.))
                        .overflow_y_scroll()
                        .child(wrapped(summary)),
                ),
            );
        }
        panel
    }
}
