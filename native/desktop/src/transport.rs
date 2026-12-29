//! The network threads own their sockets. Dropping their handles ends the workers.
//! Commands never survive a disconnect. Backpressure on metrics is independent of video.
use gpui::RenderImage;
use image::{Frame, ImageFormat, ImageReader, Limits, RgbaImage};
use lionscope_core::{
    client::{Host, Input, Packet, ScreenInfo},
    live::{Command, Update},
};
use openh264::{decoder::Decoder, formats::YUVSource};
use std::{
    io::{self, Cursor},
    sync::{
        Arc,
        mpsc::{self, Receiver, SyncSender, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};

pub struct Connection {
    pub updates: Receiver<io::Result<Update>>,
    pub commands: SyncSender<Command>,
}

impl Connection {
    pub fn direct() -> Self {
        let (tx, updates) = mpsc::sync_channel(8);
        let (commands, requests) = mpsc::sync_channel(8);
        thread::spawn(move || lionscope_core::adb::run(requests, tx));
        Self { updates, commands }
    }

    pub fn open(host: Host) -> Self {
        let (tx, updates) = mpsc::sync_channel(4);
        let (commands, requests) = mpsc::sync_channel(8);
        thread::spawn(move || {
            let run = || -> io::Result<()> {
                let mut feed = host.live()?;
                loop {
                    match requests.try_recv() {
                        Ok(request) => feed.send(&request)?,
                        Err(TryRecvError::Disconnected) => return Ok(()),
                        Err(TryRecvError::Empty) => {}
                    }
                    if let Some(update) = feed.read()?
                        && tx.send(Ok(update)).is_err()
                    {
                        return Ok(());
                    }
                }
            };
            if let Err(err) = run() {
                let _ = tx.send(Err(err));
            }
        });
        Self { updates, commands }
    }
}

pub struct Mirror {
    pub serial: String,
    pub image: Option<Picture>,
    pub error: Option<String>,
    pub input: SyncSender<Input>,
    pub frames: Receiver<io::Result<Picture>>,
}

pub struct Picture {
    pub image: Arc<RenderImage>,
    pub width: u32,
    pub height: u32,
    pub codec: &'static str,
}

impl Mirror {
    pub fn connect(host: Host, serial: String, png: bool) -> Self {
        let (tx, frames) = mpsc::sync_channel(1);
        let (input, commands) = mpsc::sync_channel(32);
        let target = serial.clone();
        thread::spawn(move || {
            if let Err(err) = stream(host, &target, png, &commands, &tx) {
                let _ = tx.send(Err(err));
            }
        });
        Self {
            serial,
            image: None,
            error: None,
            input,
            frames,
        }
    }
}

fn stream(
    host: Host,
    serial: &str,
    png: bool,
    commands: &Receiver<Input>,
    tx: &SyncSender<io::Result<Picture>>,
) -> io::Result<()> {
    let mut socket = host.screen(serial, png)?;
    let mut decoder = Video::default();
    let mut info = None;
    let mut waiting = Some(Instant::now());
    let mut failures = 0;
    loop {
        if waiting.is_some_and(|since| since.elapsed() > Duration::from_secs(12)) {
            return Err(io::Error::other("Timed out waiting for a screen frame."));
        }
        loop {
            match commands.try_recv() {
                Ok(input) => socket.send(input)?,
                Err(TryRecvError::Disconnected) => return Ok(()),
                Err(TryRecvError::Empty) => break,
            }
        }
        let Some(packet) = socket.read()? else {
            continue;
        };
        match packet {
            Packet::Info(ScreenInfo::ScreenInfo {
                serial: source,
                codec,
                frame_width,
                frame_height,
            }) => {
                if source != serial || !valid_dimensions(frame_width, frame_height) {
                    return Err(io::Error::other("Unexpected screen target or size."));
                }
                info = Some((codec, frame_width, frame_height));
                decoder = Video::default();
                waiting = Some(Instant::now());
            }
            Packet::Info(ScreenInfo::ScreenError { message }) => {
                return Err(io::Error::other(
                    message.chars().take(300).collect::<String>(),
                ));
            }
            Packet::Info(ScreenInfo::Other) => {}
            frame => {
                let Some((codec, w, h)) = &info else { continue };
                let (pixels, label) = match frame {
                    Packet::Png(bytes) if codec == "png" => (decode_png(&bytes)?, "PNG"),
                    Packet::Video { config, key, bytes } if codec == "h264" => {
                        match decoder.decode(config, key, bytes) {
                            Ok(Some(pixels)) => {
                                failures = 0;
                                (pixels, "H.264")
                            }
                            Ok(None) => continue,
                            Err(_) if failures < 2 => {
                                failures += 1;
                                decoder = Video::default();
                                socket.send(Input::KeyFrame)?;
                                waiting = Some(Instant::now());
                                continue;
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    _ => continue,
                };
                if pixels.dimensions() != (*w, *h) {
                    return Err(io::Error::other("Frame size differs from screen metadata."));
                }
                waiting = None;
                let image = Arc::new(RenderImage::new([Frame::new(pixels)]));
                // Decode inter-frame dependencies even if the UI is a frame behind.
                if let Err(mpsc::TrySendError::Disconnected(_)) = tx.try_send(Ok(Picture {
                    image,
                    width: *w,
                    height: *h,
                    codec: label,
                })) {
                    return Ok(());
                }
            }
        }
    }
}

fn valid_dimensions(w: u32, h: u32) -> bool {
    (1..=4096).contains(&w) && (1..=4096).contains(&h) && w * h <= 4096 * 2160
}

fn bgra(mut image: RgbaImage) -> RgbaImage {
    for pixel in image.pixels_mut() {
        pixel.0.swap(0, 2);
    }
    image
}

pub(super) fn decode_png(data: &[u8]) -> io::Result<RgbaImage> {
    let mut reader = ImageReader::with_format(Cursor::new(data), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(48 * 1024 * 1024);
    reader.limits(limits);
    Ok(bgra(
        reader
            .decode()
            .map_err(|_| io::Error::other("Invalid PNG frame."))?
            .into_rgba8(),
    ))
}

#[derive(Default)]
struct Video {
    decoder: Option<Decoder>,
    config: Vec<u8>,
}

impl Video {
    fn decode(&mut self, config: bool, key: bool, bytes: Vec<u8>) -> io::Result<Option<RgbaImage>> {
        if config {
            if bytes.len() > 256 * 1024 {
                return Err(io::Error::other("Oversized codec configuration."));
            }
            self.config = bytes;
            self.decoder = None;
            return Ok(None);
        }
        if self.decoder.is_none() && !key {
            return Ok(None);
        }
        let mut packet = Vec::new();
        let input = if key && !self.config.is_empty() {
            packet.extend_from_slice(&self.config);
            packet.extend_from_slice(&bytes);
            &packet
        } else {
            &bytes
        };
        if self.decoder.is_none() {
            self.decoder =
                Some(Decoder::new().map_err(|_| io::Error::other("Cannot start H.264 decoder."))?);
        }
        let Some(frame) = self
            .decoder
            .as_mut()
            .unwrap()
            .decode(input)
            .map_err(|_| io::Error::other("Cannot decode H.264 stream."))?
        else {
            return Ok(None);
        };
        let (w, h) = frame.dimensions();
        if !valid_dimensions(w as u32, h as u32) {
            return Err(io::Error::other("Oversized video frame."));
        }
        let mut data = RgbaImage::new(w as u32, h as u32);
        frame.write_rgba8(&mut data);
        Ok(Some(bgra(data)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_waits_for_a_keyframe_and_rejects_huge_input() {
        let mut video = Video::default();
        assert!(video.decode(false, false, vec![1]).unwrap().is_none());
        assert!(video.decode(true, false, vec![1; 300000]).is_err());
        assert!(!valid_dimensions(u32::MAX, 4));
        assert!(!valid_dimensions(4096, 4096));
        assert!(!valid_dimensions(0, 12));
        assert!(valid_dimensions(540, 1200));
        assert!(decode_png(b"bad frame").is_err());
        assert_eq!(
            bgra(RgbaImage::from_raw(1, 1, vec![16, 24, 255, 255]).unwrap()).into_raw(),
            [255, 24, 16, 255]
        );
    }

    #[test]
    #[ignore = "isolated local Lionscope with a synthetic emulator session and FFmpeg required"]
    fn decode_sample_mirror() {
        let host = Host::from_env().unwrap();
        let serial = std::env::var("LIONSCOPE_TEST_EMULATOR").unwrap();
        assert!(serial.starts_with("emulator-"));
        let status = host.query("status", &serde_json::json!({})).unwrap();
        assert_eq!(
            status["result"]["session"]["packageName"],
            "io.github.risyadul.lionscope.sample"
        );
        assert_eq!(status["result"]["session"]["serial"], serial);
        for png in [true, false] {
            let mirror = Mirror::connect(host, serial.clone(), png);
            let pic = mirror
                .frames
                .recv_timeout(Duration::from_secs(16))
                .unwrap()
                .unwrap();
            assert_eq!(pic.codec, if png { "PNG" } else { "H.264" });
            assert!(pic.width > 0 && pic.height > 0);
            assert_eq!(
                pic.image.as_bytes(0).unwrap().len(),
                (pic.width * pic.height * 4) as usize
            );
        }
    }
}
