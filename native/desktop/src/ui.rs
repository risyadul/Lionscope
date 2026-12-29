//! Native component palette. Values in logical desktop pixels.
use crate::Workspace;
use gpui::{prelude::*, *};
use std::borrow::Cow;

pub const PAPER: u32 = 0xffffff;
pub const SIDE: u32 = 0xf3f5f8;
pub const SOFT: u32 = 0xf8f9fb;
pub const LINE: u32 = 0xe3e6ed;
pub const FAINT: u32 = 0xeff1f5;
pub const TEXT: u32 = 0x202630;
pub const SUB: u32 = 0x525e70;
pub const QUIET: u32 = 0x68768a;
pub const INK: u32 = 0x172232;
pub const BLUE: u32 = 0x295bc7;
pub const TINT: u32 = 0xe5ecff;
pub const TEAL: u32 = 0x058475;
pub const ORANGE: u32 = 0xd06120;
pub const RED: u32 = 0xc33d36;
pub const MONO: &str = if cfg!(target_os = "macos") {
    "Menlo"
} else {
    "monospace"
};
pub type Cx<'a> = Context<'a, Workspace>;

pub struct Icons;
impl AssetSource for Icons {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        macro_rules! assets {
            ($($name:literal),*) => {match path {
                $($name => Some(Cow::Borrowed(&include_bytes!(concat!("../assets/", $name, ".svg"))[..]))),*,
                _=>None
            }}
        }
        Ok(assets!(
            "activity",
            "database",
            "chart-no-axes-gantt",
            "logs",
            "globe",
            "layers",
            "folders",
            "file-box",
            "smartphone",
            "refresh-cw",
            "chevrons-up-down",
            "chevron-right",
            "chevron-left",
            "external-link",
            "play",
            "pause",
            "square",
            "x",
            "search",
            "panel-right",
            "arrow-left",
            "circle",
            "folder-open",
            "clock-3",
            "scan-line",
            "copy",
            "camera",
            "zoom-in",
            "zoom-out",
            "panel-left",
            "arrow-up-right"
        ))
    }
    fn list(&self, _: &str) -> Result<Vec<SharedString>> {
        Ok(Vec::new())
    }
}

pub fn row() -> Div {
    div().flex().flex_row().items_center().min_w_0()
}
pub fn col() -> Div {
    div().flex().flex_col().min_h_0().min_w_0()
}
pub fn spacer() -> Div {
    div().flex_1()
}
pub fn rule() -> Div {
    div().h_px().w_full().flex_shrink_0().bg(rgb(LINE))
}
pub fn dot(color: u32) -> Div {
    div()
        .size(px(7.))
        .rounded_full()
        .flex_shrink_0()
        .bg(rgb(color))
}
pub fn text(s: impl Into<SharedString>, size: f32, color: u32) -> Div {
    div()
        .min_w_0()
        .text_size(px(size))
        .text_color(rgb(color))
        .truncate()
        .child(s.into())
}
pub fn mono(s: impl Into<SharedString>, size: f32, color: u32) -> Div {
    text(s, size, color).font_family(MONO)
}
pub fn strong(s: impl Into<SharedString>, size: f32, color: u32) -> Div {
    text(s, size, color).font_weight(FontWeight::SEMIBOLD)
}
pub fn icon(name: &'static str, size: f32, color: u32) -> Svg {
    svg()
        .path(name)
        .size(px(size))
        .flex_shrink_0()
        .text_color(rgb(color))
}

pub fn target(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    cx: &mut Cx,
    f: impl Fn(&mut Workspace, &mut Window, &mut Cx) + 'static,
) -> Stateful<Div> {
    row()
        .id(id)
        .role(Role::Button)
        .aria_label(label)
        .focusable()
        .tab_stop(true)
        .cursor_pointer()
        .focus_visible(|s| s.border_1().border_color(rgb(BLUE)))
        .on_click(cx.listener(move |this, _, window, cx| {
            cx.stop_propagation();
            f(this, window, cx);
            cx.notify();
        }))
}
pub fn action(
    id: &'static str,
    label: &'static str,
    glyph: &'static str,
    cx: &mut Cx,
    f: impl Fn(&mut Workspace, &mut Window, &mut Cx) + 'static,
) -> Stateful<Div> {
    target(id, label, cx, f)
        .flex_shrink_0()
        .justify_center()
        .gap(px(6.))
        .px(px(11.))
        .h(px(30.))
        .rounded(px(7.))
        .border_1()
        .border_color(rgb(LINE))
        .bg(rgb(PAPER))
        .hover(|s| s.bg(rgb(FAINT)))
        .when(!glyph.is_empty(), |e| e.child(icon(glyph, 15., SUB)))
        .child(strong(label, 12., TEXT))
}
pub fn primary(
    id: &'static str,
    label: &'static str,
    glyph: &'static str,
    cx: &mut Cx,
    f: impl Fn(&mut Workspace, &mut Window, &mut Cx) + 'static,
) -> Stateful<Div> {
    target(id, label, cx, f)
        .flex_shrink_0()
        .justify_center()
        .gap(px(7.))
        .px(px(13.))
        .h(px(32.))
        .rounded(px(7.))
        .bg(rgb(BLUE))
        .hover(|s| s.bg(rgb(0x204aa4)))
        .when(!glyph.is_empty(), |e| e.child(icon(glyph, 15., PAPER)))
        .child(strong(label, 13., PAPER))
}
pub fn tool(
    id: &'static str,
    label: &'static str,
    glyph: &'static str,
    cx: &mut Cx,
    f: impl Fn(&mut Workspace, &mut Window, &mut Cx) + 'static,
) -> Stateful<Div> {
    target(id, label, cx, f)
        .size(px(28.))
        .justify_center()
        .flex_shrink_0()
        .rounded(px(6.))
        .hover(|s| s.bg(rgb(LINE)))
        .child(icon(glyph, 16., SUB))
}
pub fn empty(glyph: &'static str, title: &'static str, body: impl Into<SharedString>) -> Div {
    col()
        .flex_1()
        .items_center()
        .justify_center()
        .px(px(24.))
        .gap(px(8.))
        .child(icon(glyph, 26., QUIET))
        .child(strong(title, 15., TEXT))
        .child(
            div()
                .max_w(px(420.))
                .text_size(px(13.))
                .text_color(rgb(SUB))
                .text_center()
                .child(body.into()),
        )
}

pub fn ready_time(ms: Option<f64>, confidence: Option<&str>) -> String {
    let time = format_ms(ms);
    if ms.is_some() && confidence != Some("measured") {
        format!("~{time}")
    } else {
        time
    }
}

pub fn format_ms(ms: Option<f64>) -> String {
    match ms {
        Some(n) if n >= 60000. => {
            format!("{}m {:02}s", (n / 60000.) as u64, (n / 1000.) as u64 % 60)
        }
        Some(n) if n >= 1000. => format!("{:.2} s", n / 1000.),
        Some(n) if n >= 100. => format!("{n:.0} ms"),
        Some(n) => format!("{n:.1} ms"),
        None => "—".into(),
    }
}
pub fn bytes(n: u64) -> String {
    let mut v = n as f64;
    for unit in ["B", "KiB", "MiB", "GiB"] {
        if v < 1024. || unit == "GiB" {
            return if unit == "B" {
                format!("{n} B")
            } else {
                format!("{v:.1} {unit}")
            };
        }
        v /= 1024.;
    }
    unreachable!()
}
pub fn clock(ts: f64) -> String {
    let ms = ts.max(0.) as u64;
    format!(
        "{:02}:{:02}:{:02}.{:03}",
        ms / 3600000 % 24,
        ms / 60000 % 60,
        ms / 1000 % 60,
        ms % 1000
    )
}
