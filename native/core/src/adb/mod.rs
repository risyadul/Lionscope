//! Direct ADB mode has no listening socket, SDK link or device-control primitives.
//! A single worker owns the capture. It stops when its command channel is dropped.
mod parse;

use crate::live::{Command, Device, InstalledApp, Session, Update};
use parse::{FrameHistory, Reading};
use std::{
    env, io,
    path::PathBuf,
    process::Stdio,
    sync::mpsc::{Receiver, RecvTimeoutError, SyncSender},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::AsyncReadExt,
    process::Command as Child,
    runtime::{Builder, Runtime},
    time::timeout,
};

const OUTPUT_LIMIT: usize = 2 * 1024 * 1024;
const POLL: Duration = Duration::from_secs(1);

pub fn runtime() -> io::Result<Runtime> {
    Builder::new_current_thread().enable_all().build()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone)]
pub struct Adb(PathBuf);
impl Default for Adb {
    fn default() -> Self {
        if let Some(path) = env::var_os("LIONSCOPE_ADB").filter(|p| !p.is_empty()) {
            return Self(path.into());
        }
        let binary = if cfg!(windows) { "adb.exe" } else { "adb" };
        let mut candidates = Vec::new();
        for key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
            if let Some(root) = env::var_os(key).filter(|s| !s.is_empty()) {
                candidates.push(PathBuf::from(root));
            }
        }
        if let Some(home) = env::var_os("HOME") {
            let dir = PathBuf::from(home);
            candidates.extend([dir.join("Library/Android/sdk"), dir.join("Android/Sdk")]);
        }
        if let Some(base) = env::var_os("LOCALAPPDATA") {
            candidates.push(PathBuf::from(base).join("Android/Sdk"));
        }
        Self(
            candidates
                .into_iter()
                .map(|dir| dir.join("platform-tools").join(binary))
                .find(|path| path.is_file())
                .unwrap_or_else(|| binary.into()),
        )
    }
}

impl Adb {
    async fn run(&self, args: &[&str]) -> io::Result<String> {
        let mut child = Child::new(&self.0)
            .args(args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| {
                io::Error::other("Cannot start adb. Check Android platform-tools or LIONSCOPE_ADB.")
            })?;
        let mut stdout = child.stdout.take().unwrap().take(OUTPUT_LIMIT as u64 + 1);
        let result = timeout(Duration::from_secs(5), async {
            let mut buf = Vec::new();
            stdout.read_to_end(&mut buf).await?;
            if buf.len() > OUTPUT_LIMIT {
                return Err(io::Error::other("ADB response exceeded 2 MiB."));
            }
            if !child.wait().await?.success() {
                return Err(io::Error::other(
                    "ADB request failed. Check device connection and USB authorization.",
                ));
            }
            Ok(String::from_utf8_lossy(&buf).into_owned())
        })
        .await;
        match result {
            Ok(Ok(text)) => Ok(text),
            failure => {
                let _ = child.kill().await;
                failure.unwrap_or_else(|_| {
                    Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "ADB request timed out.",
                    ))
                })
            }
        }
    }

    async fn shell(&self, serial: &str, script: &str) -> io::Result<String> {
        if !parse::valid_serial(serial) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid device serial.",
            ));
        }
        self.run(&["-s", serial, "shell", script]).await
    }

    pub async fn devices(&self) -> io::Result<Vec<Device>> {
        Ok(parse::devices(&self.run(&["devices", "-l"]).await?))
    }

    pub async fn apps(&self, serial: &str) -> io::Result<Vec<InstalledApp>> {
        let (all, third, ps) = tokio::join!(
            self.shell(serial, "pm list packages"),
            self.shell(serial, "pm list packages -3"),
            self.shell(serial, "ps -A -o PID,NAME")
        );
        Ok(parse::apps(&all?, &third?, &ps.unwrap_or_default()))
    }

    pub async fn capture(&self, serial: &str, package: &str) -> io::Result<Capture> {
        if !parse::valid_package(package) || !parse::valid_serial(serial) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid device serial or application ID.",
            ));
        }
        let before = now();
        let text = self
            .shell(
                serial,
                "getconf CLK_TCK; nproc --all; date +%s%3N; getprop ro.build.version.sdk",
            )
            .await?;
        let after = now();
        let mut lines = text.lines().map(str::trim);
        let ticks = lines.next().and_then(|n| n.parse().ok()).filter(|n| *n > 0);
        let cores = lines.next().and_then(|n| n.parse().ok()).filter(|n| *n > 0);
        let epoch = lines
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .filter(|n| *n > 1_000_000_000_000);
        let api = lines.next().and_then(|n| n.parse::<u32>().ok());
        let (Some(ticks), Some(cores)) = (ticks, cores) else {
            return Err(io::Error::other(
                "Could not read device clock ticks and CPU count.",
            ));
        };
        if api.is_none_or(|v| v < 24) {
            return Err(io::Error::other(
                "Direct ADB mode requires Android API 24 or later.",
            ));
        }
        let packages = self
            .shell(serial, &format!("pm list packages {package}"))
            .await?;
        if !packages
            .lines()
            .any(|line| line.trim().strip_prefix("package:") == Some(package))
        {
            return Err(io::Error::other(
                "App is not installed on the selected device.",
            ));
        }
        let session = Session {
            status: "waiting_for_process".into(),
            serial: Some(serial.into()),
            package_name: Some(package.into()),
            started_at: Some(now()),
            ..Default::default()
        };
        Ok(Capture {
            adb: self.clone(),
            serial: serial.into(),
            package: package.into(),
            session,
            ticks,
            cores,
            clock_delta: epoch.map(|device| (before as f64 + after as f64) / 2. - device as f64),
            cpu: None,
            frames: FrameHistory::default(),
            last_memory: None,
            log_cursor: now() as f64,
        })
    }
}

pub struct Capture {
    adb: Adb,
    serial: String,
    package: String,
    pub session: Session,
    ticks: u32,
    cores: u32,
    clock_delta: Option<f64>,
    cpu: Option<Reading>,
    frames: FrameHistory,
    last_memory: Option<Instant>,
    log_cursor: f64,
}

impl Capture {
    /// Command-line captures omit logcat unless it was explicitly requested.
    pub fn without_logs(mut self) -> Self {
        self.clock_delta = None;
        self
    }
    fn reset(&mut self) {
        self.session.status = "waiting_for_process".into();
        self.session.pid = None;
        self.cpu = None;
        self.frames = FrameHistory::default();
        self.last_memory = None;
        self.log_cursor = now() as f64;
    }

    async fn reading(&self) -> io::Result<Option<Reading>> {
        // Only a validated package is interpolated. The device's PID is accepted solely
        // as decimal digits. Verify it still maps to the requested package after stat.
        let script = format!(
            r#"p=$(pidof {0}); p=${{p%% *}}; case "$p" in ''|*[!0-9]*) echo waiting;; *) cat /proc/uptime /proc/$p/stat && pidof {0} || echo changed;; esac"#,
            self.package
        );
        let data = self.adb.shell(&self.serial, &script).await?;
        if data.trim() == "waiting" {
            return Ok(None);
        }
        let Some(stat) = parse::stat(&data) else {
            return Err(io::Error::other(
                "Cannot read the process counters for this app.",
            ));
        };
        if !data
            .lines()
            .last()
            .unwrap_or_default()
            .split_ascii_whitespace()
            .any(|n| n.parse::<u32>() == Ok(stat.pid))
        {
            return Ok(None);
        }
        Ok(Some(stat))
    }

    pub async fn poll(&mut self) -> io::Result<Vec<Update>> {
        let mut updates = Vec::new();
        let Some(first) = self.reading().await? else {
            if self.session.pid.is_some() {
                self.reset();
                updates.push(Update::Session {
                    session: self.session.clone(),
                });
            }
            return Ok(updates);
        };
        if self.cpu.is_some_and(|old| !old.same_process(first)) {
            self.reset();
        }
        let pid = first.pid;
        let collect_memory = self
            .last_memory
            .is_none_or(|time| time.elapsed() >= Duration::from_secs(3));
        let gfx = format!("dumpsys gfxinfo {pid} framestats");
        let mem = format!("dumpsys meminfo --local {pid}");
        let log = format!("logcat -d -t 250 -v epoch --pid={pid}");
        let (frames, memory, logs) = tokio::join!(
            self.adb.shell(&self.serial, &gfx),
            async {
                if collect_memory {
                    self.adb.shell(&self.serial, &mem).await.ok()
                } else {
                    None
                }
            },
            async {
                if self.clock_delta.is_some() {
                    self.adb.shell(&self.serial, &log).await.ok()
                } else {
                    None
                }
            },
        );
        // Avoid attributing samples, especially log lines, to a reused PID.
        let Some(last) = self
            .reading()
            .await?
            .filter(|last| last.same_process(first))
        else {
            self.reset();
            return Ok(vec![Update::Session {
                session: self.session.clone(),
            }]);
        };
        let ts = now() as f64;
        if self.session.pid != Some(pid) {
            self.session.pid = Some(pid);
            self.session.status = "running".into();
            updates.push(Update::Session {
                session: self.session.clone(),
            });
        }
        if let Some(old) = self.cpu.replace(last)
            && let Some(sample) = last.delta(old, self.ticks, self.cores, ts)
        {
            updates.push(Update::Cpu { sample });
        }
        if let Ok(data) = frames
            && let Some(sample) = self.frames.update(&data, last.uptime, ts)
        {
            updates.push(Update::Frames { sample });
        }
        if collect_memory {
            self.last_memory = Some(Instant::now());
            if let Some(sample) = memory.as_deref().and_then(|data| parse::memory(data, ts)) {
                updates.push(Update::Memory { sample });
            }
        }
        if let (Some(data), Some(offset)) = (logs, self.clock_delta) {
            let entries = parse::logs(&data, pid, offset, self.log_cursor, ts);
            if !entries.is_empty() {
                self.log_cursor = entries.iter().map(|l| l.ts).fold(self.log_cursor, f64::max);
                updates.push(Update::Logs { entries });
            }
        }
        Ok(updates)
    }
}

/// UI worker for a direct, private session. There is deliberately no default target.
/// Closing the UI cancels collection and never force-stops the Android app.
pub fn run(commands: Receiver<Command>, events: SyncSender<io::Result<Update>>) {
    let Ok(runtime) = runtime() else {
        let _ = events.send(Err(io::Error::other("Could not start the ADB runtime.")));
        return;
    };
    let adb = Adb::default();
    let mut capture = None::<Capture>;
    let mut next = Instant::now();
    let mut refresh = next;
    loop {
        let now = Instant::now();
        let wait = if capture.is_some() {
            next.min(refresh)
        } else {
            refresh
        };
        let answer: io::Result<Vec<Update>> =
            match commands.recv_timeout(wait.saturating_duration_since(now)) {
                Ok(Command::RefreshDevices) => runtime
                    .block_on(adb.devices())
                    .map(|devices| vec![Update::Devices { devices }]),
                Ok(Command::ListApps { serial }) => runtime
                    .block_on(adb.apps(&serial))
                    .map(|apps| vec![Update::Apps { serial, apps }]),
                Ok(Command::StartSession {
                    serial,
                    package_name,
                }) if capture.is_none() => runtime
                    .block_on(adb.capture(&serial, &package_name))
                    .map(|running| {
                        let session = running.session.clone();
                        capture = Some(running);
                        next = Instant::now();
                        vec![Update::Session { session }]
                    }),
                Ok(Command::StopSession) => Ok(capture
                    .take()
                    .map(|mut running| {
                        running.session.status = "idle".into();
                        running.session.pid = None;
                        Update::Session {
                            session: running.session,
                        }
                    })
                    .into_iter()
                    .collect()),
                Ok(_) => Err(io::Error::other(
                    "This operation requires the local server.",
                )),
                Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) if Instant::now() >= refresh => {
                    refresh = Instant::now() + Duration::from_secs(6);
                    runtime
                        .block_on(adb.devices())
                        .map(|devices| vec![Update::Devices { devices }])
                }
                Err(RecvTimeoutError::Timeout) => {
                    let Some(running) = capture.as_mut() else {
                        continue;
                    };
                    let start = Instant::now();
                    let result = runtime.block_on(running.poll());
                    next = (start + POLL).max(Instant::now() + Duration::from_millis(100));
                    match result {
                        Ok(updates) => Ok(updates),
                        Err(e) => {
                            let mut session = running.session.clone();
                            capture = None;
                            session.status = "error".into();
                            session.pid = None;
                            session.error = Some(e.to_string());
                            Ok(vec![Update::Session { session }])
                        }
                    }
                }
            };
        let out = answer.unwrap_or_else(|err| {
            vec![Update::Error {
                message: err.to_string(),
            }]
        });
        for update in out {
            if events.send(Ok(update)).is_err() {
                return;
            }
        }
    }
}
