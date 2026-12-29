use crate::{
    Options, demo,
    transport::{Connection, Mirror},
    ui::*,
};
use gpui::*;
use lionscope_core::{
    artifacts::{self, Artifact},
    client::{Host, Input, Recording, Report, Timeline, Visit},
    live::{Command, Live, Samples, Update},
};
use std::{
    io,
    path::PathBuf,
    process,
    sync::mpsc::TryRecvError,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    #[default]
    Performance,
    Visits,
    Logs,
    Network,
    Inspector,
    Storage,
    Stalls,
    Reports,
    Artifacts,
}
impl Page {
    pub const ALL: [Self; 9] = [
        Self::Performance,
        Self::Visits,
        Self::Logs,
        Self::Network,
        Self::Stalls,
        Self::Inspector,
        Self::Storage,
        Self::Reports,
        Self::Artifacts,
    ];
    pub fn title(self) -> &'static str {
        match self {
            Self::Performance => "Performance",
            Self::Visits => "Screen visits",
            Self::Logs => "Logcat",
            Self::Network => "Network",
            Self::Stalls => "Stalls",
            Self::Inspector => "Layout Inspector",
            Self::Storage => "Storage",
            Self::Reports => "Reports",
            Self::Artifacts => "Artifacts",
        }
    }
    pub fn icon(self) -> &'static str {
        match self {
            Self::Performance => "activity",
            Self::Visits => "chart-no-axes-gantt",
            Self::Logs => "logs",
            Self::Network => "globe",
            Self::Stalls => "clock-3",
            Self::Inspector => "layers",
            Self::Storage => "database",
            Self::Reports => "folders",
            Self::Artifacts => "file-box",
        }
    }
    pub fn searchable(self) -> bool {
        matches!(
            self,
            Self::Logs | Self::Network | Self::Inspector | Self::Visits | Self::Reports
        )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dialog {
    Targets,
    Stop,
}

/// A file can be in flight independently of the latest server detail request.
#[derive(Default)]
pub struct Loading {
    server: Option<Page>,
    file: bool,
}

impl Loading {
    pub fn active(&self, page: Page) -> bool {
        if page == Page::Artifacts {
            self.file
        } else {
            self.server == Some(page)
        }
    }
}

pub struct Workspace {
    pub focus: FocusHandle,
    pub host: Host,
    pub live: Live,
    pub page: Page,
    pub source: crate::Source,
    pub dialog: Option<Dialog>,
    pub pending: Option<Instant>,
    pub filter: String,
    pub typing: bool,
    pub system_apps: bool,
    pub warnings_only: bool,
    pub paused: Option<Samples>,
    pub range_secs: u32,
    pub bottom: Page,
    pub visits: Vec<Visit>,
    pub selected_visit: Option<u64>,
    pub timeline: Option<Timeline>,
    pub cursors: Vec<String>,
    pub zoom: f32,
    pub selected_span: Option<u64>,
    pub main_only: bool,
    pub longest_first: bool,
    pub selected_request: Option<u64>,
    pub request_body: bool,
    pub selected_node: Option<u32>,
    pub preview: crate::inspector::Preview,
    pub selected_log: Option<lionscope_core::live::Log>,
    pub selected_stall: Option<f64>,
    pub reports: Vec<Report>,
    pub report: Option<Recording>,
    pub artifact: Option<(String, Artifact)>,
    pub loading: Loading,
    file_token: u64,
    pub mirror: Option<Mirror>,
    pub png: bool,
    pub dragging: bool,
    pub last_move: Option<Instant>,
    pub compact: bool,
    pub notice: Option<String>,
    pub offline: Option<String>,
    pub chart_cursor: Option<f32>,
    pub chart_bounds: std::rc::Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
    pub screen_bounds: std::rc::Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
    pub starting: bool,
    connection: Option<Connection>,
    retry_at: Instant,
    refresh_at: Instant,
    refreshing: bool,
    epoch: u64,
    detail_token: u64,
}

impl Workspace {
    pub fn new(options: Options, window: &mut Window, cx: &mut Cx) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        let mut view = Self {
            focus,
            host: options.host,
            live: Live::default(),
            page: Page::Performance,
            source: options.source,
            dialog: None,
            pending: None,
            filter: String::new(),
            typing: false,
            system_apps: false,
            warnings_only: false,
            paused: None,
            range_secs: 60,
            bottom: if options.source == crate::Source::Direct {
                Page::Logs
            } else {
                Page::Visits
            },
            visits: vec![],
            selected_visit: None,
            timeline: None,
            cursors: Vec::new(),
            zoom: 1.,
            selected_span: None,
            main_only: false,
            longest_first: false,
            selected_request: None,
            request_body: false,
            selected_node: None,
            preview: Default::default(),
            selected_log: None,
            selected_stall: None,
            reports: vec![],
            report: None,
            artifact: None,
            loading: Loading::default(),
            file_token: 0,
            mirror: None,
            png: false,
            dragging: false,
            last_move: None,
            compact: false,
            notice: None,
            offline: None,
            chart_cursor: None,
            chart_bounds: Default::default(),
            screen_bounds: Default::default(),
            connection: None,
            retry_at: Instant::now(),
            refresh_at: Instant::now(),
            refreshing: false,
            epoch: 0,
            detail_token: 0,
            starting: false,
        };
        #[cfg(feature = "visual-checks")]
        crate::visual::schedule(window, cx, options.source);
        if options.source == crate::Source::Demo {
            view.load_demo(cx);
        } else {
            view.connect();
        }
        if let Some(path) = options.file {
            view.open_artifact(path, cx);
        }
        cx.spawn(async move |this, cx| {
            let mut wait = 16;
            loop {
                cx.background_executor()
                    .timer(Duration::from_millis(wait))
                    .await;
                let Ok(next) = this.update(cx, |view, cx| view.tick(cx)) else {
                    break;
                };
                wait = next;
            }
        })
        .detach();
        view
    }

    pub fn connected(&self) -> bool {
        if self.direct() {
            self.connection.is_some()
        } else {
            !self.example() && !self.live.server_version.is_empty()
        }
    }
    pub fn direct(&self) -> bool {
        self.source == crate::Source::Direct
    }
    pub fn example(&self) -> bool {
        self.source == crate::Source::Demo
    }
    pub fn available(&self, page: Page) -> bool {
        if self.example() && page == Page::Storage {
            return false;
        }
        !self.direct() || matches!(page, Page::Performance | Page::Logs | Page::Artifacts)
    }
    pub fn change_source(&mut self, source: crate::Source, cx: &mut Cx) {
        if self.live.session.active() || self.pending.is_some() || self.starting {
            return;
        }
        self.connection = None;
        self.source = source;
        self.notice = None;
        self.offline = None;
        self.reset_session(cx);
        self.bottom = if self.direct() {
            Page::Logs
        } else {
            Page::Visits
        };
        self.reports.clear();
        self.report = None;
        self.live = Live::default();
        self.show(Page::Performance, cx);
        self.connect();
    }
    pub fn samples(&self) -> &Samples {
        self.paused.as_ref().unwrap_or(&self.live.samples)
    }

    pub fn show(&mut self, page: Page, cx: &mut Cx) {
        if !self.available(page) {
            self.notice=Some("This workspace requires the local server. Stop Direct ADB and switch to server mode.".into());
            return;
        }
        if self.page == Page::Network && page != Page::Network {
            self.select_request(None);
        }
        if self.page == Page::Storage && page != Page::Storage {
            self.live.storage.clear();
        }
        self.page = page;
        if page == Page::Visits
            && self.paused.is_some()
            && self.timeline.is_none()
            && let Some(id) = self.selected_visit
        {
            self.fetch_timeline(id, cx);
        }
        self.dialog = None;
        self.typing = false;
        self.filter.clear();
        self.chart_cursor = None;
        if page == Page::Reports && self.connected() {
            self.load_reports(cx);
        }
        if page == Page::Visits {
            self.refresh_at = Instant::now();
        }
    }

    pub fn freeze(&mut self) {
        if self.example() || !self.connected() || self.live.session.started_at.is_none() {
            return;
        }
        if self.paused.take().is_none() {
            self.paused = Some(self.live.samples.clone());
        } else {
            self.refresh_at = Instant::now();
        }
        self.chart_cursor = None;
    }

    fn reset_session(&mut self, cx: &mut Cx) {
        self.epoch += 1;
        self.detail_token += 1;
        self.refreshing = false;
        self.loading.server = None;
        self.pending = None;
        self.paused = None;
        self.chart_cursor = None;
        self.visits.clear();
        self.timeline = None;
        self.cursors.clear();
        self.selected_visit = None;
        self.selected_span = None;
        self.main_only = false;
        self.longest_first = false;
        self.zoom = 1.;
        self.selected_request = None;
        self.selected_node = None;
        self.selected_log = None;
        self.selected_stall = None;
        self.live.app_target = None;
        self.live.apps = None;
        self.filter.clear();
        self.typing = false;
        self.dialog = None;
        self.refresh_at = Instant::now();
        self.close_mirror(None, cx);
    }

    pub fn close_mirror(&mut self, window: Option<&mut Window>, cx: &mut Cx) {
        if let Some(mirror) = self.mirror.take()
            && let Some(pic) = mirror.image
        {
            cx.drop_image(pic.image, window);
        }
        self.dragging = false;
        self.screen_bounds.set(None);
    }

    pub fn toggle_mirror(&mut self, window: &mut Window, cx: &mut Cx) {
        if self.direct() {
            return;
        }
        if self.mirror.is_some() {
            self.close_mirror(Some(window), cx);
            return;
        }
        if !self.connected() {
            return;
        }
        if let Some(serial) = self.live.session.serial.as_ref().filter(|s| {
            self.live
                .devices
                .iter()
                .any(|d| d.serial == **s && d.state == "device")
        }) {
            self.mirror = Some(Mirror::connect(self.host, serial.clone(), self.png));
        } else {
            self.choose_target();
        }
    }

    pub fn input(&mut self, input: Input) {
        if let Some(mirror) = &mut self.mirror
            && mirror.error.is_none()
            && mirror.image.is_some()
            && mirror.input.try_send(input).is_err()
        {
            // Dropping a release would leave a pointer down. Close the socket instead.
            self.notice = Some("Mirror input interrupted. Reopen the mirror.".into());
            mirror.error = Some("Mirror input interrupted.".into());
            self.dragging = false;
            let (closed, _) = std::sync::mpsc::sync_channel(0);
            mirror.input = closed;
        }
    }

    pub fn load_demo(&mut self, cx: &mut Cx) {
        self.connection = None;
        self.source = crate::Source::Demo;
        self.bottom = Page::Visits;
        self.offline = None;
        self.reset_session(cx);
        self.report = None;
        self.reports.clear();
        self.live = demo::session();
        self.visits = demo::visits();
        self.selected_visit = self.visits.first().map(|v| v.id);
        self.timeline = self.visits.first().map(demo::timeline);
        self.page = Page::Performance;
        self.notice = None;
    }

    pub fn connect(&mut self) {
        if self.example() || self.connection.is_some() {
            return;
        }
        self.connection = Some(if self.direct() {
            Connection::direct()
        } else {
            Connection::open(self.host)
        });
    }

    fn disconnected(&mut self, message: String, cx: &mut Cx) {
        self.connection = None;
        self.retry_at = Instant::now() + Duration::from_secs(4);
        if self.connected() {
            if self.pending.is_some() {
                self.notice = Some("Connection lost. Check session state before retrying.".into());
            }
            self.reset_session(cx);
            self.report = None;
            self.reports.clear();
            self.live = Live::default();
        }
        self.offline = Some(message);
        cx.notify();
    }

    fn tick(&mut self, cx: &mut Cx) -> u64 {
        if self.example() {
            return 250;
        }
        let now = Instant::now();
        if self.live.storage.expire() || self.live.network.expire() {
            cx.notify();
        }
        if self.connection.is_none() && now >= self.retry_at {
            self.connect();
        }
        if self
            .pending
            .is_some_and(|start| start.elapsed() > Duration::from_secs(15))
        {
            self.pending = None;
            self.notice = Some("No confirmation. Check session state before retrying.".into());
            cx.notify();
        }
        for _ in 0..64 {
            let Some(conn) = &self.connection else {
                break;
            };
            let update = match conn.updates.try_recv() {
                Ok(Ok(update)) => update,
                Ok(Err(err)) => {
                    self.disconnected(err.to_string(), cx);
                    break;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.disconnected("Server disconnected.".into(), cx);
                    break;
                }
            };
            let revision = self.live.revision;
            let first = matches!(update, Update::Hello { .. });
            let inspection = matches!(update, Update::Inspection { .. });
            if let Update::InspectorSelection { selection } = &update {
                // An agent-origin selection must never be echoed as a user click.
                self.selected_node = selection
                    .as_ref()
                    .filter(|s| {
                        self.live
                            .inspection
                            .as_ref()
                            .is_some_and(|i| i.id == s.snapshot_id)
                    })
                    .map(|s| s.node_id);
            }
            let was_active = self.live.session.active();
            self.live.apply(update);
            if revision != self.live.revision {
                self.reset_session(cx);
                if self.page == Page::Reports {
                    self.load_reports(cx);
                }
            }
            if was_active && !self.live.session.active() {
                self.pending = None;
                self.dialog = None;
                self.refresh_at = Instant::now();
            }
            if self
                .selected_request
                .is_some_and(|id| !self.samples().http.iter().any(|r| r.id == id))
            {
                self.select_request(None);
            }
            if inspection {
                self.selected_node = None;
            }
            if let Some(err) = self.live.error.take() {
                self.pending = None;
                self.notice = Some(err);
            }
            if first {
                self.offline = None;
                self.starting = false;
                if self.page == Page::Reports {
                    self.load_reports(cx);
                }
            }
            if self.mirror.as_ref().is_some_and(|m| {
                !self
                    .live
                    .devices
                    .iter()
                    .any(|d| d.serial == m.serial && d.state == "device")
            }) {
                self.close_mirror(None, cx);
            }
            cx.notify();
        }
        self.update_preview(cx);
        if self.connected()
            && !self.direct()
            && self.live.session.started_at.is_some()
            && !self.refreshing
            && now >= self.refresh_at
            && self.paused.is_none()
            && matches!(self.page, Page::Performance | Page::Visits)
        {
            self.fetch_visits(cx);
        }
        if let Some(mirror) = self.mirror.as_mut()
            && mirror.error.is_none()
        {
            match mirror.frames.try_recv() {
                Ok(Ok(frame)) => {
                    if let Some(previous) = mirror.image.replace(frame) {
                        cx.drop_image(previous.image, None);
                    }
                    cx.notify();
                }
                Ok(Err(e)) => {
                    mirror.error = Some(e.to_string());
                    cx.notify();
                }
                Err(TryRecvError::Disconnected) => {
                    mirror.error = Some("Screen disconnected.".into());
                    cx.notify();
                }
                Err(TryRecvError::Empty) => {}
            }
            return 16;
        }
        if self.connection.is_none() { 250 } else { 50 }
    }

    pub fn send(&mut self, command: Command) -> bool {
        if self.connected()
            && self
                .connection
                .as_ref()
                .is_some_and(|c| c.commands.try_send(command).is_ok())
        {
            self.notice = None;
            true
        } else {
            self.notice = Some("Server unavailable or busy. Check the connection.".into());
            false
        }
    }

    pub fn choose_target(&mut self) {
        if !self.connected() {
            return;
        }
        self.dialog = Some(Dialog::Targets);
        self.filter.clear();
        self.typing = true;
        self.live.app_target = None;
        self.live.apps = None;
        self.send(Command::RefreshDevices);
        if let Some(serial) = self
            .live
            .session
            .serial
            .clone()
            .filter(|s| {
                self.live
                    .devices
                    .iter()
                    .any(|d| d.serial == *s && d.state == "device")
            })
            .or_else(|| {
                self.live
                    .devices
                    .iter()
                    .find(|d| d.state == "device")
                    .map(|d| d.serial.clone())
            })
        {
            self.list_apps(serial);
        }
    }

    pub fn list_apps(&mut self, serial: String) {
        self.filter.clear();
        let command = self.live.request_apps(serial);
        if !self.send(command) {
            self.live.app_target = None;
        }
    }

    pub fn start(&mut self, serial: String, package_name: String) {
        if self.live.app_target.as_ref() != Some(&serial)
            || !self.live.apps.as_ref().is_some_and(|(device, apps)| {
                *device == serial && apps.iter().any(|app| app.package_name == package_name)
            })
            || self.pending.is_some()
            || self.live.session.active()
        {
            return;
        }
        if self.send(Command::StartSession {
            serial,
            package_name,
        }) {
            self.pending = Some(Instant::now());
            self.dialog = None;
            self.typing = false;
            self.filter.clear();
            self.live.storage.clear();
            self.page = Page::Performance;
        }
    }

    pub fn stop(&mut self) {
        if self.live.session.active() && self.pending.is_none() && self.send(Command::StopSession) {
            self.pending = Some(Instant::now());
        }
        self.dialog = None;
    }

    fn fetch_visits(&mut self, cx: &mut Cx) {
        self.refresh_at =
            Instant::now() + Duration::from_secs(if self.live.session.active() { 3 } else { 30 });
        self.refreshing = true;
        let (host, epoch) = (self.host, self.epoch);
        let work = cx.background_executor().spawn(async move { host.visits() });
        cx.spawn(async move |this, cx| {
            let result = work.await;
            let _ = this.update(cx, |view, cx| {
                if view.epoch != epoch {
                    return;
                }
                view.refreshing = false;
                if view.paused.is_some() {
                    return;
                }
                match result {
                    Ok(visits) => {
                        view.visits = visits;
                        let selected = view
                            .selected_visit
                            .filter(|id| view.visits.iter().any(|v| v.id == *id));
                        let id = selected.or_else(|| view.visits.first().map(|v| v.id));
                        if id != view.selected_visit {
                            view.selected_visit = id;
                            view.selected_span = None;
                            view.timeline = None;
                            view.cursors.clear();
                        }
                        if let Some(id) = id
                            && view.page == Page::Visits
                            && view.cursors.is_empty()
                            && !view.loading.active(Page::Visits)
                        {
                            view.fetch_timeline(id, cx);
                        }
                    }
                    Err(e) => {
                        view.refresh_at = Instant::now() + Duration::from_secs(30);
                        if view.page == Page::Visits {
                            view.notice = Some(e.to_string());
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn visit(&mut self, id: u64, cx: &mut Cx) {
        self.show(Page::Visits, cx);
        self.selected_visit = Some(id);
        self.selected_span = None;
        self.timeline = None;
        self.cursors.clear();
        self.zoom = 1.;
        self.fetch_timeline(id, cx);
    }

    pub fn turn_page(&mut self, next: bool, cx: &mut Cx) {
        let Some(data) = &self.timeline else {
            return;
        };
        if self.loading.active(Page::Visits) {
            return;
        }
        let mut cursors = self.cursors.clone();
        if next {
            let Some(cursor) = data
                .next_cursor
                .as_ref()
                .filter(|v| data.has_more && v.len() <= 192)
            else {
                return;
            };
            if cursors.len() >= 100 || cursors.contains(cursor) {
                self.notice = Some("This page is no longer available. Refresh the visit.".into());
                return;
            }
            cursors.push(cursor.clone());
        } else if cursors.pop().is_none() {
            return;
        }
        self.fetch_page(data.visit.id, cursors, cx);
    }

    fn fetch_timeline(&mut self, id: u64, cx: &mut Cx) {
        self.fetch_page(id, Vec::new(), cx);
    }

    fn fetch_page(&mut self, id: u64, cursors: Vec<String>, cx: &mut Cx) {
        let Some(visit) = self.visits.iter().find(|v| v.id == id) else {
            return;
        };
        if self.example() {
            self.timeline = Some(demo::timeline(visit));
            return;
        }
        let enter = visit.enter_ts;
        let cursor = cursors.last().cloned();
        self.job(
            cx,
            move |host| host.timeline_page(id, cursor.as_deref()),
            move |view, data| {
                if view.selected_visit == Some(id) && data.visit.enter_ts == enter {
                    if view.cursors != cursors {
                        view.selected_span = None;
                        view.zoom = 1.;
                    }
                    view.cursors = cursors;
                    if view
                        .selected_span
                        .is_some_and(|id| !data.spans.iter().any(|span| span.seq_id == id))
                    {
                        view.selected_span = None;
                        view.zoom = 1.;
                    }
                    view.timeline = Some(data);
                }
            },
        );
    }

    pub fn load_reports(&mut self, cx: &mut Cx) {
        if self.connected() && !self.direct() {
            self.job(
                cx,
                |host| host.reports(),
                |view, reports| {
                    if let Some(record) = &view.report
                        && !reports.iter().any(|r| r.id == record.header.id)
                    {
                        view.report = None;
                    }
                    view.reports = reports;
                },
            );
        }
    }
    pub fn open_report(&mut self, id: String, cx: &mut Cx) {
        self.report = None;
        self.job(
            cx,
            move |host| host.report(&id),
            |view, report| view.report = Some(report),
        );
    }

    // Only the latest explicit detail request may change the active selection.
    fn job<T: Send + 'static>(
        &mut self,
        cx: &mut Cx,
        work: impl FnOnce(Host) -> io::Result<T> + Send + 'static,
        done: impl FnOnce(&mut Self, T) + 'static,
    ) {
        self.detail_token += 1;
        let (host, token) = (self.host, self.detail_token);
        self.loading.server = Some(self.page);
        let task = cx.background_executor().spawn(async move { work(host) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |view, cx| {
                if token != view.detail_token {
                    return;
                }
                view.loading.server = None;
                match result {
                    Ok(value) => done(view, value),
                    Err(e) => view.notice = Some(e.to_string()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn choose_file(&mut self, cx: &mut Cx) {
        let dialog = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some("Analyze".into()),
        });
        cx.spawn(async move |this, cx| {
            let result = dialog.await;
            let _ = this.update(cx, |view, cx| {
                match result {
                    Ok(Ok(Some(paths))) => {
                        if let Some(path) = paths.into_iter().next() {
                            view.open_artifact(path, cx);
                        }
                    }
                    Ok(Ok(None)) => {}
                    _ => view.notice = Some("Could not open the file picker.".into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn open_artifact(&mut self, path: PathBuf, cx: &mut Cx) {
        self.show(Page::Artifacts, cx);
        self.artifact = None;
        self.notice = None;
        // File reads are local and independent of the current server and target.
        self.file_token += 1;
        let token = self.file_token;
        self.loading.file = true;
        let task = cx.background_executor().spawn(async move {
            let name = path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            artifacts::inspect(&path).map(|file| (name, file))
        });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |view, cx| {
                if view.file_token == token {
                    view.loading.file = false;
                    match result {
                        Ok(data) => view.artifact = Some(data),
                        Err(e) => view.notice = Some(e.to_string()),
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn start_server(&mut self, cx: &mut Cx) {
        if self.starting || self.connected() || self.example() {
            return;
        }
        let host = self.host;
        self.starting = true;
        let task = cx
            .background_executor()
            .spawn(async move { launch_server(host) });
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |view, cx| {
                view.starting = false;
                if !view.connected() {
                    if let Err(err) = result {
                        view.notice = Some(err.to_string());
                    }
                    view.retry_at = Instant::now();
                    view.connect();
                }
                cx.notify();
            });
        })
        .detach();
    }
}

fn launch_server(host: Host) -> io::Result<()> {
    let exe = std::env::current_exe()?;
    let bundle = exe
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.join("Resources/lionscope/dist/lionscope.mjs"));
    let cli = if exe.parent().is_some_and(|p| p.ends_with("MacOS")) {
        bundle.ok_or_else(|| io::Error::other("Missing bundled server."))?
    } else {
        // A development build lives in native/target/{debug,release}.
        exe.ancestors()
            .nth(4)
            .ok_or_else(|| io::Error::other("Start the CLI separately."))?
            .join("cli/dist/lionscope.mjs")
    };
    if !cli.is_file() {
        return Err(io::Error::other(
            "Build the server with npm run build:cli, or start Lionscope separately.",
        ));
    }
    let node = ["/opt/homebrew/bin/node", "/usr/local/bin/node"]
        .into_iter()
        .find(|p| std::path::Path::new(p).is_file())
        .unwrap_or("node");
    let status = process::Command::new(node)
        .arg(cli)
        .arg("start")
        .arg("--port")
        .arg(host.port().to_string())
        .stdin(process::Stdio::null())
        .stdout(process::Stdio::null())
        .stderr(process::Stdio::null())
        .status()
        .map_err(|_| io::Error::other("Node.js 22.12 or later is required to start the server."))?;
    if !status.success() {
        return Err(io::Error::other(
            "Server failed to start. Check Lionscope logs or start the CLI manually.",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Loading, Page};
    #[test]
    fn files_and_remote_details_finish_independently() {
        let mut loading = Loading {
            server: Some(Page::Reports),
            file: true,
        };
        assert!(loading.active(Page::Artifacts) && loading.active(Page::Reports));
        assert!(!loading.active(Page::Visits));
        loading.server = None;
        assert!(loading.active(Page::Artifacts) && !loading.active(Page::Reports));
        loading.server = Some(Page::Reports);
        loading.file = false;
        assert!(loading.active(Page::Reports) && !loading.active(Page::Artifacts));
    }
}
