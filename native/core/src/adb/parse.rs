//! Parsers for the same Android counters as server/src/parsers. Do not use command
//! output as another command. Truncated, unrecognized and unavailable counters stay absent.
use crate::live::{Cpu, Device, Frames, InstalledApp, Log, Memory};
use std::collections::{BTreeSet, HashMap, VecDeque};

pub(super) fn valid_serial(s: &str) -> bool {
    if s.starts_with('[') {
        return matches!(s.parse::<std::net::SocketAddr>(),Ok(addr) if addr.is_ipv6() && addr.port()>0);
    }
    !s.is_empty()
        && s.len() <= 260
        && !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

pub(super) fn valid_package(s: &str) -> bool {
    s.len() <= 255
        && s.contains('.')
        && s.split('.').all(|part| {
            part.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
}

pub(super) fn resumed_package(text: &str) -> Option<&str> {
    let resumed = text.lines().map(str::trim).find(|line| {
        line.starts_with("topResumedActivity=") || line.starts_with("mResumedActivity:")
    })?;
    resumed
        .split_ascii_whitespace()
        .filter_map(|word| word.split_once('/'))
        .map(|(name, _)| name)
        .find(|name| valid_package(name))
}

pub(super) fn devices(output: &str) -> Vec<Device> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_ascii_whitespace();
            let (serial, state) = (fields.next()?, fields.next()?);
            if !valid_serial(serial) || !matches!(state, "device" | "offline" | "unauthorized") {
                return None;
            }
            let model = fields
                .find_map(|field| field.strip_prefix("model:"))
                .map(|name| name.chars().take(128).collect());
            Some(Device {
                serial: serial.into(),
                model,
                state: state.into(),
            })
        })
        .take(128)
        .collect()
}

fn packages(output: &str) -> BTreeSet<&str> {
    output
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .filter(|name| valid_package(name))
        .collect()
}

pub(super) fn apps(all: &str, third: &str, ps: &str) -> Vec<InstalledApp> {
    let pids = ps
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_ascii_whitespace();
            let pid = fields.next()?.parse::<u32>().ok()?;
            let name = fields.next()?;
            (valid_package(name) && pid > 0).then_some((name, pid))
        })
        .collect::<HashMap<_, _>>();
    let user = packages(third);
    let mut list = packages(all)
        .union(&user)
        .map(|name| InstalledApp {
            package_name: (*name).into(),
            pid: pids.get(name).copied(),
            third_party: user.contains(name),
        })
        .collect::<Vec<_>>();
    list.sort_by(|a, b| {
        b.pid
            .is_some()
            .cmp(&a.pid.is_some())
            .then_with(|| b.third_party.cmp(&a.third_party))
            .then_with(|| a.package_name.cmp(&b.package_name))
    });
    list
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Reading {
    pub pid: u32,
    pub start: u64,
    pub ticks: u64,
    pub threads: u32,
    pub uptime: f64,
}
impl Reading {
    pub fn same_process(self, other: Self) -> bool {
        self.pid == other.pid && self.start == other.start
    }
    pub fn delta(self, old: Self, tick_rate: u32, cores: u32, ts: f64) -> Option<Cpu> {
        if !self.same_process(old) || self.uptime <= old.uptime || tick_rate == 0 || cores == 0 {
            return None;
        }
        let ticks = self.ticks.checked_sub(old.ticks)?;
        let fraction =
            ticks as f64 / ((self.uptime - old.uptime) * tick_rate as f64 * cores as f64);
        Some(Cpu {
            ts,
            threads: self.threads,
            percent: (fraction * 100.).min(100.),
        })
    }
}

pub(super) fn stat(data: &str) -> Option<Reading> {
    let mut lines = data.lines();
    let uptime = lines
        .next()?
        .split_ascii_whitespace()
        .next()?
        .parse::<f64>()
        .ok()?;
    if !uptime.is_finite() || uptime < 0. {
        return None;
    }
    let text = lines.next()?;
    let (pid, tail) = text.split_once('(')?;
    let (_, tail) = tail.rsplit_once(')')?;
    let fields = tail.split_ascii_whitespace().take(20).collect::<Vec<_>>();
    Some(Reading {
        pid: pid.trim().parse().ok()?,
        start: fields.get(19)?.parse().ok()?,
        ticks: fields
            .get(11)?
            .parse::<u64>()
            .ok()?
            .checked_add(fields.get(12)?.parse().ok()?)?,
        threads: fields.get(17)?.parse().ok()?,
        uptime,
    })
}

pub(super) fn memory(data: &str, ts: f64) -> Option<Memory> {
    let value = |label: &str| {
        data.lines().find_map(|line| {
            line.trim_start()
                .strip_prefix(label)?
                .split_ascii_whitespace()
                .next()?
                .parse()
                .ok()
        })
    };
    let total = value("TOTAL PSS:").or_else(|| value("TOTAL "))?;
    Some(Memory {
        ts,
        total_pss_kb: total,
        java_heap_kb: value("Java Heap:").unwrap_or(0),
        native_heap_kb: value("Native Heap:").unwrap_or(0),
    })
}

/// The shell checks pidof before and after reading stat. A disappearing
/// process is a transient state, while inaccessible counters on a stable PID are an error.
pub(super) fn process_reading(text: &str) -> std::io::Result<Option<Reading>> {
    if text.trim() == "waiting" {
        return Ok(None);
    }
    let Some((first, rest)) = text.split_once('\n') else {
        return Err(std::io::Error::other("Invalid process probe."));
    };
    let pid = first
        .trim()
        .parse::<u32>()
        .map_err(|_| std::io::Error::other("Invalid process ID."))?;
    let Some((counters, last)) = rest.trim_end().rsplit_once('\n') else {
        if rest.trim() == "changed" {
            return Ok(None);
        }
        return Err(std::io::Error::other("Incomplete process probe."));
    };
    if !last.split_whitespace().any(|n| n.parse::<u32>() == Ok(pid)) {
        return Ok(None);
    }
    let reading = stat(counters)
        .ok_or_else(|| std::io::Error::other("Cannot read the process counters for this app."))?;
    Ok((reading.pid == pid).then_some(reading))
}

struct Frame {
    vsync: u64,
    duration: f64,
    deadline_missed: Option<bool>,
    interval: Option<u64>,
}

struct FrameBatch {
    frames: Vec<Frame>,
    inferred: Option<u64>,
}

fn parse_frames(data: &str) -> Option<FrameBatch> {
    let mut inferred = None::<u64>;
    let mut found = false;
    let mut frames = Vec::new();
    let mut blocks = data.split("---PROFILEDATA---").skip(1);
    while let (Some(block), Some(_)) = (blocks.next(), blocks.next()) {
        let mut lines = block.trim().lines();
        let Some(header) = lines.next() else { continue };
        let columns = header.split(',').map(str::trim).collect::<Vec<_>>();
        let index = |name| columns.iter().position(|&n| n == name);
        let (Some(vsync), Some(end)) = (index("IntendedVsync"), index("FrameCompleted")) else {
            continue;
        };
        let (flags, deadline, interval, start) = (
            index("Flags"),
            index("FrameDeadline"),
            index("FrameInterval"),
            index("FrameStartTime"),
        );
        found = true;
        let start_index = frames.len();
        for line in lines.take(4096) {
            let cells = line.split(',').take(128).collect::<Vec<_>>();
            let val = |i: Option<usize>| cells.get(i?)?.trim().parse::<u64>().ok();
            let (Some(begin), Some(done)) = (val(Some(vsync)), val(Some(end))) else {
                continue;
            };
            if begin == 0
                || done < begin
                || done - begin > 60_000_000_000
                || val(flags).is_some_and(|f| f & 15 != 0)
            {
                continue;
            }
            let interval = [val(interval), val(start)]
                .into_iter()
                .flatten()
                .find(|&v| (4_000_000..=50_000_000).contains(&v));
            let deadline_missed = val(deadline).filter(|&d| d > 0).map(|d| done > d);
            frames.push(Frame {
                vsync: begin,
                duration: (done - begin) as f64 / 1e6,
                interval,
                deadline_missed,
            });
        }
        // Infer gaps inside each window. Interleaved windows must not shorten the cadence.
        let window = &mut frames[start_index..];
        window.sort_unstable_by_key(|f| f.vsync);
        for pair in window.windows(2) {
            let gap = pair[1].vsync - pair[0].vsync;
            if (4_000_000..=50_000_000).contains(&gap) {
                inferred = Some(inferred.map_or(gap, |old| old.min(gap)));
            }
        }
    }
    found.then_some(FrameBatch { frames, inferred })
}

/// Read-only polling: do not issue 'gfxinfo reset', which would discard another profiler's samples.
#[derive(Default)]
pub(super) struct FrameHistory {
    last: Option<(u64, f64)>,
    inferred: VecDeque<u64>,
    interval_ns: Option<u64>,
}

impl FrameHistory {
    pub fn update(&mut self, data: &str, at: f64, ts: f64) -> Option<Frames> {
        let FrameBatch {
            mut frames,
            inferred,
        } = parse_frames(data)?;
        // Multiple windows can draw on the same vsync. Retain the slowest only.
        frames.sort_by(|a, b| {
            a.vsync
                .cmp(&b.vsync)
                .then_with(|| b.duration.total_cmp(&a.duration))
        });
        frames.dedup_by_key(|f| f.vsync);
        let prior = self.last.map_or(0, |last| last.0);
        frames.retain(|frame| frame.vsync > prior);
        let high = frames.last().map_or(prior, |frame| frame.vsync);
        let mut reported = frames
            .iter()
            .filter_map(|frame| frame.interval)
            .collect::<Vec<_>>();
        if !reported.is_empty() {
            reported.sort_unstable();
            self.interval_ns = Some(reported[(reported.len() - 1) / 2]);
        } else if let Some(gap) = inferred {
            if self.inferred.len() >= 8 {
                self.inferred.pop_front();
            }
            self.inferred.push_back(gap);
            self.interval_ns = self.inferred.iter().min().copied();
        }
        let (_, then) = self.last.replace((high, at))?;
        if at <= then {
            return None;
        }
        frames.sort_unstable_by(|a, b| a.duration.total_cmp(&b.duration));
        let n = frames.len();
        let p90 = frames
            .get((n * 9).div_ceil(10).saturating_sub(1))
            .map_or(0., |f| f.duration);
        let interval_ms = self.interval_ns.map_or(1000. / 60., |ns| ns as f64 / 1e6);
        let fps = n as f64 / (at - then);
        let jank_count = frames
            .iter()
            .filter(|f| f.deadline_missed.unwrap_or(f.duration > interval_ms))
            .count() as u32;
        Some(Frames {
            ts,
            fps: if self.interval_ns.is_some() {
                fps.min(1000. / interval_ms)
            } else {
                fps
            },
            frame_count: n as u32,
            jank_count,
            p90_ms: p90,
        })
    }
}

pub(super) fn logs(data: &str, pid: u32, offset: f64, after: f64, now: f64) -> Vec<Log> {
    data.lines()
        .filter_map(|line| {
            let mut line = line.trim_start();
            let mut token = || {
                let (value, rest) = line.split_once(char::is_whitespace)?;
                line = rest.trim_start();
                Some(value)
            };
            let ts = token()?.parse::<f64>().ok()? * 1000. + offset;
            if !ts.is_finite()
                || ts <= after
                || ts > now + 1000.
                || token()?.parse::<u32>().ok()? != pid
            {
                return None;
            }
            let tid = token()?.parse().ok()?;
            let level = token()?;
            if !matches!(level, "V" | "D" | "I" | "W" | "E" | "F" | "A") {
                return None;
            }
            let (tag, msg) = line.split_once(':')?;
            Some(Log {
                ts,
                pid,
                tid,
                level: level.into(),
                tag: tag.trim_end().chars().take(128).collect(),
                message: msg.trim_start().chars().take(4000).collect(),
            })
        })
        .take(250)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resumed_package_never_matches_a_background_or_prefixed_package() {
        assert_eq!(
            resumed_package(
                "task org.example/.Demo\n topResumedActivity=ActivityRecord{abc u0 org.example.other/.MainActivity t1}"
            ),
            Some("org.example.other")
        );
        assert_eq!(resumed_package("no activity org.example/.Demo"), None);
        assert_eq!(
            resumed_package(
                "topResumedActivity=null\n topResumedActivity=ActivityRecord{abc u0 org.example/.MainActivity t1}"
            ),
            None
        );
    }

    #[test]
    fn identifiers_are_data_not_shell_fragments() {
        for bad in ["", "-s", "a b", "usb;echo", "a\nb", "--help"] {
            assert!(!valid_serial(bad));
        }
        for bad in [
            "a",
            "app..name",
            "abc.def;id",
            "abc.1name",
            "ab.cd\n",
            "-z.product",
            "a.b*",
        ] {
            assert!(!valid_package(bad));
        }
        assert!(valid_package("org.example.shop_debug"));
        assert!(valid_serial("[::1]:5555"));
    }

    #[test]
    fn package_list_orders_running_first_and_omits_unknown_processes() {
        let a = apps(
            "package:org.z\npackage:org.a\npackage:bad",
            "package:org.b",
            "PID NAME\n20 org.z\n21 org.a:remote",
        );
        assert_eq!(a[0].pid, Some(20));
        assert!(a[1].third_party);
        assert_eq!(a[2].package_name, "org.a");
        assert_eq!(
            devices("List of devices attached\nemulator-5724 device model:Pixel\nnope bad").len(),
            1
        );
    }

    #[test]
    fn cpu_uses_start_ticks_to_reject_reused_pids() {
        let a = stat("10.00 0.0\n222 (a)b (c)) S 1 2 3 4 5 6 7 8 9 10 20 4 13 14 15 16 5 18 1234")
            .unwrap();
        assert_eq!((a.pid, a.ticks, a.threads, a.start), (222, 24, 5, 1234));
        let b = Reading {
            ticks: 124,
            uptime: 12.,
            ..a
        };
        assert_eq!(b.delta(a, 100, 2, 1.).unwrap().percent, 25.);
        assert!(b.delta(Reading { start: 5678, ..a }, 100, 2, 1.).is_none());
        assert!(a.delta(b, 100, 2, 1.).is_none());
        assert!(stat("permission denied").is_none());
    }

    #[test]
    fn summaries_handle_both_pss_layouts() {
        let mem = memory(
            "Java Heap: 100 110\nNative Heap: 34 40\nTOTAL PSS: 2020 TOTAL RSS: 3122",
            1.,
        )
        .unwrap();
        assert_eq!(
            (mem.java_heap_kb, mem.native_heap_kb, mem.total_pss_kb),
            (100, 34, 2020)
        );
        assert_eq!(memory("TOTAL 1142 12", 0.).unwrap().total_pss_kb, 1142);
        assert!(memory("No process", 0.).is_none());
    }

    #[test]
    fn gfx_priming_no_duplicates_vendor_flags_deadline_and_bad_frames() {
        let mut history = FrameHistory::default();
        let first = "---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted,FrameDeadline\n0,1,10000001,16666667\n---PROFILEDATA---";
        let next = "---PROFILEDATA---\nFrameCompleted,Flags,IntendedVsync,FrameDeadline\n10000001,0,1,16666667\n40000002,32,20000002,30000002\n40000000,1,30000000,32000000\n---PROFILEDATA---";
        assert!(history.update(first, 1., 100.).is_none());
        let sample = history.update(next, 1.5, 600.).unwrap();
        assert_eq!(
            (
                sample.frame_count,
                sample.jank_count,
                sample.fps,
                sample.p90_ms
            ),
            (1, 1, 2., 20.)
        );
        assert_eq!(history.update(next, 2., 1100.).unwrap().frame_count, 0);
        assert!(history.update("missing", 3., 2200.).is_none());
    }

    #[test]
    fn changed_pid_waits_for_restart_but_a_denied_counter_is_an_error() {
        assert!(process_reading("waiting").unwrap().is_none());
        assert!(process_reading("11\n123 00\nchanged").unwrap().is_none());
        assert!(process_reading("11\n123 00\n12").unwrap().is_none());
        assert!(process_reading("11\n123 00\n11").is_err());
        let probe =
            "11\n125.4 0.0\n11 (demo) S 1 2 3 4 5 6 7 8 9 10 20 4 13 14 15 16 5 18 1234\n11";
        assert_eq!(process_reading(probe).unwrap().unwrap().pid, 11);
    }

    #[test]
    fn high_refresh_rate_and_overlapping_windows_count_once_at_slowest_duration() {
        let block = |rows: &str| {
            format!(
                "---PROFILEDATA---\nFlags,IntendedVsync,FrameCompleted\n{rows}\n---PROFILEDATA---\n"
            )
        };
        let mut h = FrameHistory::default();
        let prime = block("0,1000000,1300000\n0,9333333,9600000");
        assert!(h.update(&prime, 0., 1.).is_none());
        let frame = h
            .update(
                &(block("0,18000000,22000000") + &block("0,18000000,30000000")),
                1.,
                2.,
            )
            .unwrap();
        assert_eq!(
            (frame.frame_count, frame.fps, frame.p90_ms, frame.jank_count),
            (1, 1., 12., 1)
        );
    }

    #[test]
    fn logcat_filters_pid_age_and_clock() {
        let entries = logs(
            "123.400 10 7 I sample: ok\n123.402 11 8 W other: private\n121.400 10 9 D tag: old",
            10,
            500.,
            122000.,
            124000.,
        );
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].message, "ok");
        assert!((entries[0].ts - 123900.).abs() < 0.1);
    }
}
