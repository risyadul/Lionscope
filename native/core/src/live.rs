//! A bounded projection of the dashboard protocol. Optional SDK streams stay optional.
//! Never carry values (including request URLs or inspector data) between session identities.
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Device {
    pub serial: String,
    pub model: Option<String>,
    pub state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledApp {
    pub package_name: String,
    pub pid: Option<u32>,
    pub third_party: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sdk {
    pub connected: bool,
    pub api_level: Option<u32>,
    pub sdk_version: Option<String>,
    pub link_generation: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub status: String,
    pub serial: Option<String>,
    pub package_name: Option<String>,
    pub pid: Option<u32>,
    pub started_at: Option<u64>,
    pub sdk: Option<Sdk>,
    pub error: Option<String>,
}

impl Session {
    pub fn active(&self) -> bool {
        matches!(self.status.as_str(), "running" | "waiting_for_process")
    }

    pub fn identity(&self) -> (&Option<String>, &Option<String>, Option<u64>) {
        (&self.serial, &self.package_name, self.started_at)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct Cpu {
    pub ts: f64,
    pub percent: f64,
    pub threads: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub ts: f64,
    pub total_pss_kb: u64,
    pub java_heap_kb: u64,
    pub native_heap_kb: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frames {
    pub ts: f64,
    pub fps: f64,
    pub jank_count: u32,
    pub frame_count: u32,
    pub p90_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Log {
    pub ts: f64,
    pub level: String,
    pub tag: String,
    pub message: String,
    pub pid: u32,
    pub tid: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: u64,
    pub ts: f64,
    pub method: String,
    pub url: String,
    pub status: Option<u16>,
    pub state: String,
    pub duration_ms: Option<f64>,
    pub response_size: Option<u64>,
    pub screen: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stall {
    pub ts: f64,
    pub duration_ms: f64,
    pub screen: Option<String>,
    pub debugger: bool,
    pub frames: Vec<StackFrame>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StackFrame {
    pub class_name: String,
    pub method: String,
    pub file: Option<String>,
    pub line: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Display {
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspection {
    pub package_name: Option<String>,
    pub display: Option<Display>,
    pub id: String,
    pub serial: String,
    pub source: String,
    pub nodes: Vec<Node>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub id: u32,
    pub parent: Option<u32>,
    pub class_name: String,
    pub resource_id: Option<String>,
    pub bounds: [i32; 4],
    pub visible_bounds: Option<[i32; 4]>,
    pub alpha: Option<f64>,
    pub composable: Option<Composable>,
    pub text: Option<String>,
    pub content_description: Option<String>,
    pub visibility: String,
    pub clickable: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Composable {
    pub draws: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub snapshot_id: String,
    pub node_id: u32,
}

impl Inspection {
    /// Match the dashboard's front-to-back picker. Retain the deepest intersecting
    /// view of each branch and prefer visible content to empty Compose overlays.
    pub fn pick(&self, x: i32, y: i32) -> Option<u32> {
        use std::collections::HashSet;
        let mut inside = HashSet::new();
        let mut parents = HashSet::new();
        let mut covered = HashSet::new();
        for node in &self.nodes {
            if let Some(parent) = node.parent {
                parents.insert(parent);
            }
            let Some([l, t, r, b]) = node.visible_bounds else {
                continue;
            };
            if node.visibility != "visible"
                || node.alpha == Some(0.)
                || !(l..r).contains(&x)
                || !(t..b).contains(&y)
            {
                continue;
            }
            if let Some(parent) = node.parent {
                if !inside.contains(&parent) {
                    continue;
                }
                covered.insert(parent);
            }
            inside.insert(node.id);
        }
        let mut fallback = None;
        for node in self.nodes.iter().rev() {
            if !inside.contains(&node.id) || covered.contains(&node.id) {
                continue;
            }
            fallback.get_or_insert(node.id);
            let transparent = node
                .composable
                .as_ref()
                .is_some_and(|c| !c.draws.unwrap_or_else(|| parents.contains(&node.id)))
                && node.clickable != Some(true)
                && node.text.is_none()
                && node.resource_id.is_none()
                && node.content_description.is_none();
            if !transparent {
                return Some(node.id);
            }
        }
        fallback
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Samples {
    pub cpu: VecDeque<Cpu>,
    pub memory: VecDeque<Memory>,
    pub frames: VecDeque<Frames>,
    pub logs: VecDeque<Log>,
    pub stalls: VecDeque<Stall>,
    pub http: VecDeque<Request>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Update {
    Permissions {
        permissions: Permissions,
    },
    Storage {
        request_id: u32,
        response: serde_json::Value,
    },
    Hello {
        permissions: Option<Permissions>,
        storage_consent: Option<String>,
        server_version: String,
        protocol_version: u32,
    },
    Devices {
        devices: Vec<Device>,
    },
    Apps {
        serial: String,
        apps: Vec<InstalledApp>,
    },
    Session {
        session: Session,
    },
    Snapshot {
        snapshot: Box<Samples>,
    },
    Cpu {
        sample: Cpu,
    },
    Memory {
        sample: Memory,
    },
    Frames {
        sample: Frames,
    },
    Logs {
        entries: Vec<Log>,
    },
    HttpExchange {
        id: u64,
        exchange: Option<Box<crate::network::Exchange>>,
    },
    Http {
        exchange: Request,
    },
    Stall {
        sample: Stall,
    },
    InspectorSelection {
        selection: Option<Selection>,
    },
    Inspection {
        snapshot: Inspection,
    },
    Error {
        message: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Command {
    GetHttpExchange {
        id: u64,
    },
    StorageList {
        request_id: u32,
    },
    StorageRead {
        request_id: u32,
        read: serde_json::Value,
    },
    RefreshDevices,
    ListApps {
        serial: String,
    },
    StartSession {
        serial: String,
        package_name: String,
    },
    StopSession,
    Inspect {
        serial: String,
    },
    SelectInspectorNode {
        snapshot_id: String,
        node_id: Option<u32>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub storage_read: bool,
}

#[derive(Default, Debug)]
pub struct Live {
    pub network: crate::network::Detail,
    pub storage_read: bool,
    pub storage: crate::storage::Browser,
    pub server_version: String,
    pub protocol: u32,
    pub devices: Vec<Device>,
    pub session: Session,
    pub samples: Samples,
    pub inspection: Option<Inspection>,
    pub error: Option<String>,
    pub app_target: Option<String>,
    pub apps: Option<(String, Vec<InstalledApp>)>,
    pub revision: u64,
    pub log_revision: u64,
}

fn clip(value: &mut String, bytes: usize) {
    if value.len() > bytes {
        value.truncate(value.floor_char_boundary(bytes));
        value.push('…');
        value.shrink_to_fit();
    }
}

fn cap<T>(data: &mut VecDeque<T>, max: usize) {
    data.drain(..data.len().saturating_sub(max));
}

fn trim_log(log: &mut Log) {
    clip(&mut log.tag, 256);
    clip(&mut log.message, 4096);
    clip(&mut log.level, 8);
}

fn trim_request(request: &mut Request) {
    clip(&mut request.url, 4096);
    clip(&mut request.method, 32);
    clip(&mut request.state, 32);
    if let Some(name) = &mut request.screen {
        clip(name, 256);
    }
}

fn trim_stall(stall: &mut Stall) {
    stall.frames.truncate(64);
    if let Some(name) = &mut stall.screen {
        clip(name, 256);
    }
    for frame in &mut stall.frames {
        clip(&mut frame.class_name, 256);
        clip(&mut frame.method, 256);
        if let Some(name) = &mut frame.file {
            clip(name, 256);
        }
    }
}

impl Samples {
    pub fn latest(&self) -> f64 {
        [
            self.cpu.back().map(|s| s.ts),
            self.memory.back().map(|s| s.ts),
            self.frames.back().map(|s| s.ts),
            self.logs.back().map(|s| s.ts),
            self.stalls.back().map(|s| s.ts),
            self.http.back().map(|s| s.ts),
        ]
        .into_iter()
        .flatten()
        .fold(0.0, f64::max)
    }

    fn prune(&mut self) {
        let since = self.latest() - 600_000.;
        macro_rules! bound {
            ($list:ident, $limit:expr) => {{
                cap(&mut self.$list, $limit);
                while self.$list.front().is_some_and(|item| item.ts < since) {
                    self.$list.pop_front();
                }
            }};
        }
        bound!(cpu, 2400);
        bound!(memory, 2400);
        bound!(frames, 2400);
        bound!(logs, 5000);
        bound!(stalls, 200);
        bound!(http, 1000);
    }
}

impl Live {
    pub fn request_apps(&mut self, serial: String) -> Command {
        self.app_target = Some(serial.clone());
        self.apps = None;
        Command::ListApps { serial }
    }

    pub fn can_read_storage(&self) -> bool {
        self.storage_read
            && self.session.active()
            && self.session.sdk.as_ref().is_some_and(|sdk| sdk.connected)
    }

    pub fn apply(&mut self, update: Update) {
        let before_logs = self.samples.logs.len();
        match update {
            Update::Permissions { permissions } => {
                self.storage_read = permissions.storage_read;
                if !self.storage_read {
                    self.storage.clear();
                }
            }
            Update::Storage {
                request_id,
                response,
            } => {
                if self.can_read_storage() {
                    self.storage.receive(request_id, response, &self.session);
                } else {
                    self.storage.clear();
                }
            }
            Update::Hello {
                server_version,
                protocol_version,
                permissions,
                storage_consent,
            } => {
                self.storage_read = permissions.map_or_else(
                    || matches!(storage_consent.as_deref(), Some("read" | "read_write")),
                    |p| p.storage_read,
                );
                self.server_version = server_version;
                self.protocol = protocol_version;
            }
            Update::HttpExchange { id, exchange } => self.network.receive(id, exchange),
            Update::Devices { devices } => {
                self.devices = devices;
                if self.app_target.as_ref().is_some_and(|serial| {
                    !self
                        .devices
                        .iter()
                        .any(|d| d.serial == *serial && d.state == "device")
                }) {
                    self.app_target = None;
                    self.apps = None;
                }
            }
            Update::Apps { serial, apps } => {
                // The server answers concurrently. A late A reply must not discard
                // the list for B, including while the picker is still loading.
                if self.app_target.as_ref() == Some(&serial)
                    && self
                        .devices
                        .iter()
                        .any(|d| d.serial == serial && d.state == "device")
                {
                    self.apps = Some((serial, apps));
                }
            }
            Update::Session { session } => {
                let changed = session.identity() != self.session.identity();
                if changed
                    || !session.active()
                    || session.pid != self.session.pid
                    || session.sdk.as_ref().is_none_or(|sdk| !sdk.connected)
                    || self
                        .session
                        .sdk
                        .as_ref()
                        .and_then(|sdk| sdk.link_generation)
                        != session.sdk.as_ref().and_then(|sdk| sdk.link_generation)
                {
                    self.storage.clear();
                }
                if changed {
                    self.network.clear();
                    self.samples = Samples::default();
                    self.inspection = None;
                    self.error = None;
                    self.revision += 1;
                }
                self.session = session;
            }
            Update::Snapshot { snapshot } => {
                self.samples = *snapshot;
                self.samples.prune();
                self.samples.logs.iter_mut().for_each(trim_log);
                self.samples.http.iter_mut().for_each(trim_request);
                self.samples.stalls.iter_mut().for_each(trim_stall);
                self.log_revision += 1;
            }
            Update::Cpu { sample } => self.samples.cpu.push_back(sample),
            Update::Memory { sample } => self.samples.memory.push_back(sample),
            Update::Frames { sample } => self.samples.frames.push_back(sample),
            Update::Logs { entries } => {
                for mut entry in entries.into_iter().rev().take(5000).rev() {
                    trim_log(&mut entry);
                    self.samples.logs.push_back(entry);
                }
                self.log_revision += 1;
            }
            Update::Stall { mut sample } => {
                trim_stall(&mut sample);
                self.samples.stalls.push_back(sample);
            }
            Update::Http { mut exchange } => {
                trim_request(&mut exchange);
                let items = &mut self.samples.http;
                if let Some(entry) = items.iter_mut().rev().find(|item| item.id == exchange.id) {
                    *entry = exchange;
                } else {
                    items.push_back(exchange);
                }
            }
            Update::InspectorSelection { .. } => return,
            Update::Inspection { snapshot } => {
                if self
                    .session
                    .serial
                    .as_ref()
                    .is_none_or(|serial| *serial == snapshot.serial)
                {
                    self.inspection = Some(snapshot);
                }
            }
            Update::Error { mut message } => {
                clip(&mut message, 512);
                self.error = Some(message);
            }
            Update::Other => return,
        }
        self.samples.prune();
        if before_logs != self.samples.logs.len() {
            self.log_revision += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn apply(live: &mut Live, v: Value) {
        live.apply(serde_json::from_value(v).unwrap());
    }

    #[test]
    fn live_storage_resets_on_permission_and_link_changes() {
        let mut live = Live::default();
        let session = json!({"status":"running","serial":"demo","packageName":"org.example","pid":123,"startedAt":1,"sdk":{"connected":true,"linkGeneration":3}});
        apply(&mut live, json!({"type":"session","session":session}));
        assert!(!live.can_read_storage());
        apply(
            &mut live,
            json!({"type":"permissions","permissions":{"storageRead":true}}),
        );
        assert!(live.can_read_storage());
        live.storage.begin(crate::storage::Read::List).unwrap();
        let mut changed = session.clone();
        changed["sdk"]["linkGeneration"] = json!(4);
        apply(&mut live, json!({"type":"session","session":changed}));
        assert!(!live.storage.waiting());
        live.storage.begin(crate::storage::Read::List).unwrap();
        apply(
            &mut live,
            json!({"type":"permissions","permissions":{"storageRead":false}}),
        );
        apply(
            &mut live,
            json!({"type":"storage","requestId":2,"response":{"ok":true,"kind":"list","target":{"serial":"demo","packageName":"org.example","link":1},"prefs":[],"databases":[],"prefsTruncated":false}}),
        );
        assert!(
            !live.can_read_storage() && !live.storage.waiting() && live.storage.catalog.is_none()
        );
    }

    #[test]
    fn late_package_list_does_not_displace_the_active_device() {
        let mut live = Live::default();
        apply(
            &mut live,
            json!({"type":"devices","devices":[{"serial":"A","state":"device"},{"serial":"B","state":"device"}]}),
        );
        let _ = live.request_apps("A".into());
        let _ = live.request_apps("B".into());
        for serial in ["B", "A"] {
            apply(
                &mut live,
                json!({"type":"apps","serial":serial,"apps":[{"packageName":"org.example","pid":1,"thirdParty":true}]}),
            );
        }
        assert_eq!(live.apps.as_ref().unwrap().0, "B");
        apply(
            &mut live,
            json!({"type":"devices","devices":[{"serial":"A","state":"device"}]}),
        );
        apply(&mut live, json!({"type":"apps","serial":"B","apps":[]}));
        assert!(live.apps.is_none() && live.app_target.is_none());
    }

    #[test]
    fn snapshot_replaces_and_http_updates_do_not_duplicate() {
        let mut live = Live::default();
        let exchange = json!({"id":1,"ts":1234,"method":"GET","state":"pending","url":"/example","status":null});
        apply(
            &mut live,
            json!({"type":"snapshot","snapshot":{"http":[exchange],"cpu":[{"ts":1200,"threads":2,"percent":5.5}]}}),
        );
        let mut finished = exchange;
        finished["status"] = json!(204);
        apply(&mut live, json!({"type":"http","exchange":finished}));
        assert_eq!(live.samples.http.len(), 1);
        assert_eq!(live.samples.http[0].status, Some(204));
        apply(
            &mut live,
            json!({"type":"futureStream","payload":"ignored"}),
        );
        assert_eq!(live.samples.cpu.len(), 1);
        apply(&mut live, json!({"type":"snapshot","snapshot":{}}));
        assert!(live.samples.cpu.is_empty() && live.samples.http.is_empty());
    }

    #[test]
    fn same_session_keeps_history_but_restart_clears_all_app_data() {
        let mut live = Live::default();
        let mut session = json!({"status":"running","serial":"emulator-5554","packageName":"com.example","pid":42,"startedAt":100});
        apply(&mut live, json!({"type":"session","session":session}));
        apply(
            &mut live,
            json!({"type":"cpu","sample":{"ts":112.5,"percent":3.5,"threads":10}}),
        );
        apply(
            &mut live,
            json!({"type":"inspection","snapshot":{"id":"test","serial":"emulator-5554","source":"sdk","nodes":[],"truncated":false}}),
        );
        session["status"] = json!("idle");
        apply(&mut live, json!({"type":"session","session":session}));
        assert_eq!(live.samples.cpu.len(), 1);
        session["startedAt"] = json!(222);
        apply(&mut live, json!({"type":"session","session":session}));
        assert!(live.samples.cpu.is_empty() && live.inspection.is_none());
        assert_eq!(live.revision, 2);
    }

    #[test]
    fn picking_skips_invisible_clipped_and_transparent_layers() {
        let mut snapshot: Inspection = serde_json::from_value(
            json!({"id":"example","serial":"demo","source":"sdk","truncated":false,"nodes":[]}),
        )
        .unwrap();
        for (id, parent) in [
            (0, None),
            (1, Some(0)),
            (2, Some(0)),
            (3, Some(2)),
            (4, Some(0)),
        ] {
            snapshot.nodes.push(serde_json::from_value(json!({"id":id,"parent":parent,"className":"View","bounds":[0,0,100,100],"visibleBounds":[0,0,80,80],"visibility":"visible"})).unwrap());
        }
        snapshot.nodes[2].alpha = Some(0.);
        snapshot.nodes[4].composable = Some(Composable { draws: Some(false) });
        assert_eq!(snapshot.pick(10, 11), Some(1));
        assert_eq!(snapshot.pick(80, 10), None);
        snapshot.nodes[4].clickable = Some(true);
        assert_eq!(snapshot.pick(10, 11), Some(4));
    }

    #[test]
    fn caps_log_counts_and_bytes_at_unicode_boundaries() {
        let mut live = Live::default();
        let log = Log {
            ts: 1.,
            pid: 1,
            tid: 1,
            level: "I".into(),
            tag: "Test".into(),
            message: "x".into(),
        };
        let mut entries = vec![log; 6000];
        entries.last_mut().unwrap().message = "字".repeat(2000);
        live.apply(Update::Logs { entries });
        assert_eq!(live.samples.logs.len(), 5000);
        assert!(live.samples.logs.back().unwrap().message.ends_with('…'));
        live.apply(Update::Cpu {
            sample: Cpu {
                ts: 600_002.,
                threads: 1,
                percent: 0.,
            },
        });
        assert!(live.samples.logs.is_empty());
    }
}
