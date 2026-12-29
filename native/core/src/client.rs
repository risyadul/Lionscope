//! Loopback-only transport for the installed Lionscope server. No proxy, redirects,
//! browser credentials, SDK port or local permission overrides.
use crate::live::{Command, Update};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    io::{self, ErrorKind},
    net::{Ipv4Addr, TcpStream},
    num::NonZeroU16,
    time::Duration,
};
use tungstenite::{
    Message, WebSocket,
    client::{IntoClientRequest, client_with_config},
    protocol::WebSocketConfig,
};

pub const DEFAULT_PORT: u16 = 8701;
const HTTP_LIMIT: u64 = 16 * 1024 * 1024;
const LIVE_LIMIT: usize = 32 * 1024 * 1024;
const FRAME_LIMIT: usize = 8 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Clone, Copy, Debug)]
pub struct Host(NonZeroU16);

impl Default for Host {
    fn default() -> Self {
        Self(NonZeroU16::new(DEFAULT_PORT).unwrap())
    }
}

impl Host {
    pub fn from_env() -> io::Result<Self> {
        match std::env::var("LIONSCOPE_PORT") {
            Ok(port) => Self::new(port.parse().unwrap_or(0)),
            Err(std::env::VarError::NotPresent) => Ok(Self::default()),
            Err(_) => Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Invalid LIONSCOPE_PORT",
            )),
        }
    }

    pub fn new(port: u16) -> io::Result<Self> {
        NonZeroU16::new(port)
            .map(Self)
            .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "Invalid port"))
    }

    pub fn port(self) -> u16 {
        self.0.get()
    }

    pub fn origin(self) -> String {
        format!("http://127.0.0.1:{}", self.port())
    }

    fn agent(timeout: Duration) -> ureq::Agent {
        ureq::Agent::config_builder()
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(timeout))
            .build()
            .into()
    }

    fn get<T: DeserializeOwned>(self, path: &str) -> io::Result<T> {
        let response = Self::agent(TIMEOUT)
            .get(format!("{}{path}", self.origin()))
            .header("X-Lionscope-Network-Bodies", "0")
            .header("X-Lionscope-Storage-Read", "0")
            .call()
            .map_err(|_| io::Error::other("Cannot reach the local server."))?;
        if !response.status().is_success() {
            return Err(io::Error::other(format!(
                "Server returned HTTP {}.",
                response.status().as_u16()
            )));
        }
        decode(response)
    }

    /// Keep the JSON tool envelope intact (including untrusted-data notices). A failed
    /// request may already have reached Android. A POST is never automatically replayed.
    pub fn query(self, tool: &str, args: &serde_json::Value) -> io::Result<serde_json::Value> {
        if tool.is_empty()
            || tool.len() > 64
            || !tool.as_bytes()[0].is_ascii_lowercase()
            || !tool.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            || !args.is_object()
        {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Use a tool name and a JSON object.",
            ));
        }
        let body = serde_json::to_vec(args)?;
        if body.len() > 1024 * 1024 {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Arguments exceed 1 MiB.",
            ));
        }
        let response = Self::agent(Duration::from_secs(150))
            .post(format!("{}/api/agent/{tool}", self.origin()))
            .header("Content-Type", "application/json")
            .header("X-Lionscope-Agent", "1")
            .send(&body[..])
            .map_err(|_| {
                io::Error::other(
                    "No reply. The operation may have completed. Check status before retrying.",
                )
            })?;
        if response.status().is_redirection() {
            return Err(io::Error::other("Refused a redirect."));
        }
        let outcome: serde_json::Value = decode(response)?;
        if !outcome["ok"].is_boolean() {
            return Err(io::Error::other("Invalid tool response."));
        }
        Ok(outcome)
    }

    pub fn inspector_png(self, id: &str) -> io::Result<Vec<u8>> {
        if id.len() != 16
            || !id
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Invalid Inspector snapshot ID.",
            ));
        }
        let mut response = Self::agent(TIMEOUT)
            .get(format!("{}/inspector/{id}.png", self.origin()))
            .call()
            .map_err(|_| io::Error::other("Cannot reach the local server."))?;
        if !response.status().is_success() {
            return Err(io::Error::other("Snapshot expired. Capture again."));
        }
        response
            .body_mut()
            .with_config()
            .limit(HTTP_LIMIT)
            .read_to_vec()
            .map_err(|_| io::Error::other("Incomplete or oversized screenshot."))
    }

    pub fn visits(self) -> io::Result<Vec<Visit>> {
        #[derive(Deserialize)]
        struct Visits {
            visits: Vec<Visit>,
        }
        Ok(self.get::<Visits>("/api/screens/visits?limit=50")?.visits)
    }

    pub fn timeline(self, id: u64) -> io::Result<Timeline> {
        self.timeline_page(id, None)
    }

    pub fn timeline_page(self, id: u64, cursor: Option<&str>) -> io::Result<Timeline> {
        let mut path = format!("/api/screens/visits/{id}/timeline?limit=500");
        if let Some(cursor) = cursor {
            if cursor.is_empty() || cursor.len() > 192 {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "Invalid timeline cursor.",
                ));
            }
            path.push_str("&cursor=");
            path.push_str(&encode(cursor));
        }
        let data: Timeline = self.get(&path)?;
        if data.visit.id != id {
            return Err(io::Error::other("Visit changed. Refresh the visit list."));
        }
        Ok(data)
    }

    pub fn reports(self) -> io::Result<Vec<Report>> {
        #[derive(Deserialize)]
        struct Listing {
            sessions: Vec<Report>,
        }
        Ok(self.get::<Listing>("/api/reports/sessions")?.sessions)
    }

    pub fn report(self, id: &str) -> io::Result<Recording> {
        if id.is_empty()
            || id.len() > 160
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Invalid recording ID.",
            ));
        }
        #[derive(Deserialize)]
        struct Detail {
            session: Recording,
        }
        let recording = self
            .get::<Detail>(&format!("/api/reports/sessions/{id}"))?
            .session;
        if recording.header.id != id {
            return Err(io::Error::other("Recording ID mismatch."));
        }
        Ok(recording)
    }

    pub fn live(self) -> io::Result<Feed> {
        let mut socket = self.socket("/ws", LIVE_LIMIT)?;
        socket.get_mut().set_read_timeout(Some(TIMEOUT))?;
        let hello = match socket.read() {
            Ok(Message::Text(message)) => serde_json::from_str::<Update>(&message).ok(),
            _ => None,
        };
        let Some(
            hello @ Update::Hello {
                protocol_version: 1..=16,
                ..
            },
        ) = hello
        else {
            return Err(io::Error::other(
                "Unsupported Lionscope dashboard protocol.",
            ));
        };
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_millis(60)))?;
        Ok(Feed {
            socket,
            hello: Some(hello),
        })
    }

    pub fn screen(self, serial: &str, prefer_png: bool) -> io::Result<Screen> {
        if serial.is_empty() || serial.len() > 256 || serial.chars().any(char::is_control) {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Invalid device serial.",
            ));
        }
        let codec = if prefer_png { "png" } else { "auto" };
        let path = format!(
            "/ws/screen?serial={}&size=540&fps=30&codec={codec}",
            encode(serial)
        );
        let mut socket = self.socket(&path, FRAME_LIMIT)?;
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_millis(20)))?;
        Ok(Screen { socket })
    }

    fn socket(self, path: &str, limit: usize) -> io::Result<WebSocket<TcpStream>> {
        let stream = TcpStream::connect_timeout(
            &(Ipv4Addr::LOCALHOST, self.port()).into(),
            Duration::from_secs(2),
        )?;
        stream.set_read_timeout(Some(TIMEOUT))?;
        stream.set_write_timeout(Some(TIMEOUT))?;
        stream.set_nodelay(true)?;
        let mut request = format!("ws://127.0.0.1:{}{path}", self.port())
            .into_client_request()
            .map_err(|_| io::Error::other("Invalid request."))?;
        request.headers_mut().insert(
            "Origin",
            self.origin()
                .parse()
                .map_err(|_| io::Error::other("Invalid origin."))?,
        );
        let config = WebSocketConfig::default()
            .max_message_size(Some(limit))
            .max_frame_size(Some(limit));
        client_with_config(request, stream, Some(config))
            .map(|(ws, _)| ws)
            .map_err(|_| io::Error::other("Could not open the local Lionscope socket."))
    }
}

fn decode<T: DeserializeOwned>(mut response: ureq::http::Response<ureq::Body>) -> io::Result<T> {
    let bytes = response
        .body_mut()
        .with_config()
        .limit(HTTP_LIMIT)
        .read_to_vec()
        .map_err(|_| io::Error::other("Incomplete or oversized server reply."))?;
    serde_json::from_slice(&bytes).map_err(|_| io::Error::other("Unexpected server response."))
}

fn encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            use std::fmt::Write;
            write!(out, "%{b:02X}").unwrap();
        }
    }
    out
}

fn receive(socket: &mut WebSocket<TcpStream>) -> io::Result<Option<Message>> {
    match socket.read() {
        Ok(m @ (Message::Text(_) | Message::Binary(_))) => Ok(Some(m)),
        Ok(Message::Close(_)) => Err(io::Error::other("Server closed the connection.")),
        Ok(_) => {
            socket.flush().map_err(io::Error::other)?;
            Ok(None)
        }
        Err(tungstenite::Error::Io(e))
            if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
        {
            Ok(None)
        }
        Err(_) => Err(io::Error::other("Lost connection to Lionscope.")),
    }
}

pub struct Feed {
    socket: WebSocket<TcpStream>,
    hello: Option<Update>,
}

impl Feed {
    /// Short read timeout allows the owning worker to service outgoing commands.
    pub fn read(&mut self) -> io::Result<Option<Update>> {
        if self.hello.is_some() {
            return Ok(self.hello.take());
        }
        match receive(&mut self.socket)? {
            Some(Message::Text(text)) => {
                let update = serde_json::from_str(&text)
                    .map_err(|_| io::Error::other("Malformed dashboard message."))?;
                Ok((!matches!(update, Update::Other)).then_some(update))
            }
            _ => Ok(None),
        }
    }
    pub fn send(&mut self, command: &Command) -> io::Result<()> {
        send(&mut self.socket, command, 16 * 1024)
    }
}

fn send(
    socket: &mut WebSocket<TcpStream>,
    command: &impl Serialize,
    limit: usize,
) -> io::Result<()> {
    let text = serde_json::to_string(command)?;
    if text.len() > limit {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "Command too large.",
        ));
    }
    socket
        .send(Message::Text(text.into()))
        .map_err(|_| io::Error::other("Command outcome unknown. Check the session."))
}

pub struct Screen {
    socket: WebSocket<TcpStream>,
}

#[derive(Deserialize, Debug)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ScreenInfo {
    ScreenInfo {
        serial: String,
        codec: String,
        frame_width: u32,
        frame_height: u32,
    },
    ScreenError {
        message: String,
    },
    #[serde(other)]
    Other,
}

pub enum Packet {
    Info(ScreenInfo),
    Png(Vec<u8>),
    Video {
        config: bool,
        key: bool,
        bytes: Vec<u8>,
    },
}

fn binary(bytes: &[u8]) -> Option<Packet> {
    match bytes.first()? {
        1 if bytes.len() > 1 => Some(Packet::Png(bytes[1..].to_vec())),
        3 if bytes.len() > 10 => {
            let pts = f64::from_be_bytes(bytes[2..10].try_into().ok()?);
            if !pts.is_finite() || pts < 0. {
                return None;
            }
            Some(Packet::Video {
                config: bytes[1] & 1 != 0,
                key: bytes[1] & 2 != 0,
                bytes: bytes[10..].to_vec(),
            })
        }
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Nav {
    Back,
    Home,
    Recents,
}

#[derive(Clone, Copy, Debug)]
pub enum Input {
    Button(Nav),
    Touch { x: f32, y: f32, down: bool },
    KeyFrame,
}

impl Screen {
    pub fn read(&mut self) -> io::Result<Option<Packet>> {
        match receive(&mut self.socket)? {
            Some(Message::Binary(b)) => Ok(binary(&b)),
            Some(Message::Text(t)) => Ok(Some(Packet::Info(serde_json::from_str(&t)?))),
            _ => Ok(None),
        }
    }
    pub fn send(&mut self, input: Input) -> io::Result<()> {
        use serde_json::json;
        let value = match input {
            Input::Button(button) => json!({"type":"nav","button":button}),
            Input::KeyFrame => json!({"type":"keyFrame"}),
            Input::Touch { x, y, down } if (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) => {
                json!({"type":"touch","touches":[{"x":x,"y":y,"id":0,"pressure":u8::from(down)}]})
            }
            _ => return Err(io::Error::new(ErrorKind::InvalidInput, "Outside display.")),
        };
        send(&mut self.socket, &value, 2048)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ScreenName {
    pub name: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Visit {
    pub id: u64,
    pub screen: ScreenName,
    pub enter_ts: f64,
    pub duration_ms: Option<f64>,
    pub time_to_ready_ms: Option<f64>,
    pub time_to_ready_confidence: String,
    pub span_count: usize,
    pub headline: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineVisit {
    pub id: u64,
    pub enter_ts: f64,
    pub duration_ms: Option<f64>,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum Thread {
    Name(String),
    Id(u64),
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub seq_id: u64,
    pub kind: String,
    pub name: String,
    pub thread: Thread,
    pub start_offset_ms: Option<f64>,
    pub duration_ms: Option<f64>,
    pub confidence: String,
    pub attribution: String,
    pub lib: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    pub visit: TimelineVisit,
    pub spans: Vec<Span>,
    pub total_spans: usize,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub id: String,
    pub title: String,
    pub started_at: u64,
    pub duration_ms: Option<f64>,
    pub size_bytes: u64,
    pub active: bool,
    pub header: ReportHeader,
}
#[derive(Debug, Clone, Deserialize)]
pub struct ReportHeader {
    pub id: String,
    pub app: ReportApp,
    pub device: ReportDevice,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportApp {
    pub package_name: String,
}
#[derive(Debug, Clone, Deserialize)]
pub struct ReportDevice {
    pub model: Option<String>,
}
#[derive(Debug, Clone, Deserialize)]
pub struct Recording {
    pub header: ReportHeader,
    pub visits: Vec<RecordedVisit>,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedVisit {
    pub visit_id: u64,
    pub label: String,
    pub duration_ms: f64,
    pub time_to_ready_ms: Option<f64>,
    pub time_to_ready_confidence: Option<String>,
    pub frames: VisitFrames,
    pub stalls: VisitStalls,
}
#[derive(Debug, Clone, Deserialize)]
pub struct VisitFrames {
    pub total: u64,
    pub late: u64,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisitStalls {
    pub count: u64,
    pub blocked_ms: f64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    fn listener() -> (TcpListener, Host) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let host = Host::new(listener.local_addr().unwrap().port()).unwrap();
        (listener, host)
    }

    #[test]
    fn loopback_only_and_path_arguments_are_bounded() {
        let host = Host::default();
        assert!(Host::new(0).is_err());
        assert!(host.query("../admin", &json!({})).is_err());
        assert!(host.query("status", &json!([])).is_err());
        assert!(host.report("../status").is_err());
        assert!(host.inspector_png("../status").is_err());
        assert!(host.inspector_png("abcdefghijklmnop").is_err());
        assert_eq!(encode("a:b&fps=90"), "a%3Ab%26fps%3D90");
        assert_eq!(host.origin(), "http://127.0.0.1:8701");
        assert!(host.timeline_page(1, Some(&"x".repeat(193))).is_err());
    }

    #[test]
    fn live_handshake_and_commands_match_the_dashboard_wire() {
        let (listener, host) = listener();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            #[allow(clippy::result_large_err)]
            let mut ws = tungstenite::accept_hdr(
                stream,
                |req: &tungstenite::handshake::server::Request, res| {
                    assert_eq!(req.uri().path(), "/ws");
                    assert_eq!(req.headers()["origin"], host.origin());
                    Ok(res)
                },
            )
            .unwrap();
            ws.send(Message::text(
                r#"{"type":"hello","protocolVersion":16,"serverVersion":"test"}"#,
            ))
            .unwrap();
            ws.send(Message::text(
                r#"{"type":"devices","devices":[{"serial":"avd","state":"device"}]}"#,
            ))
            .unwrap();
            let got: serde_json::Value =
                serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
            assert_eq!(
                got,
                json!({"type":"startSession","serial":"avd","packageName":"org.example"})
            );
        });
        let mut feed = host.live().unwrap();
        assert!(matches!(feed.read().unwrap(), Some(Update::Hello { .. })));
        assert!(matches!(feed.read().unwrap(), Some(Update::Devices { .. })));
        feed.send(&Command::StartSession {
            serial: "avd".into(),
            package_name: "org.example".into(),
        })
        .unwrap();
        server.join().unwrap();
    }

    #[test]
    fn tool_transport_preserves_error_envelope_and_never_follows_redirect() {
        for code in [403, 307] {
            let (listener, host) = listener();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(&mut stream);
                let mut text = String::new();
                while !text.ends_with("\r\n\r\n") {
                    assert!(reader.read_line(&mut text).unwrap() > 0);
                }
                let text = text.to_lowercase();
                assert!(text.starts_with("post /api/agent/status "));
                assert!(text.contains("x-lionscope-agent: 1"));
                assert!(!text.contains("origin:"));
                let mut body = [0; 2];
                reader.read_exact(&mut body).unwrap();
                assert_eq!(&body, b"{}");
                let data = r#"{"ok":false,"code":"forbidden","error":"Restricted"}"#;
                write!(stream,"HTTP/1.1 {code} Response\r\nLocation: /forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",data.len()).unwrap();
            });
            let response = host.query("status", &json!({}));
            if code == 403 {
                assert_eq!(response.unwrap()["code"], "forbidden");
            } else {
                assert!(response.unwrap_err().to_string().contains("redirect"));
            }
            server.join().unwrap();
        }
    }

    #[test]
    fn distinguishes_video_configuration_keyframe_and_invalid_frames() {
        let mut packet = vec![3, 3];
        packet.extend(42f64.to_be_bytes());
        packet.extend([0, 0, 0, 1, 0x65]);
        assert!(matches!(
            binary(&packet),
            Some(Packet::Video {
                key: true,
                config: true,
                ..
            })
        ));
        packet[2..10].copy_from_slice(&f64::NAN.to_be_bytes());
        assert!(binary(&packet).is_none());
        assert!(binary(&[3; 10]).is_none());
        assert!(binary(&[2, 4]).is_none());
        assert!(matches!(binary(&[1, 4]), Some(Packet::Png(_))));
    }
}
