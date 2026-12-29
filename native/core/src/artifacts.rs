//! Bounded, local-only inspection. Never extract an archive, decode heap objects or retain heap strings.
use serde::Serialize;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::{Duration, Instant};
use zip::ZipArchive;

pub const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DIRECTORY_BYTES: u32 = 24 * 1024 * 1024;
const MAX_ENTRIES: usize = 50_000;
const MAX_LARGEST: usize = 32;

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Artifact {
    Hprof(HeapSummary),
    Archive(ArchiveSummary),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeapSummary {
    pub version: String,
    pub id_size: u32,
    pub timestamp_ms: u64,
    pub load_class_count: u64,
    pub utf8_count: u64,
    pub heap_dump_bytes: u64,
    pub complete: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSummary {
    pub bytes: u64,
    pub files: usize,
    pub dex_files: usize,
    pub libraries: usize,
    pub compressed_bytes: u64,
    pub uncompressed_bytes: u64,
    pub largest: Vec<Entry>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub compressed_bytes: u64,
    pub uncompressed_bytes: u64,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

pub fn inspect(path: &Path) -> io::Result<Artifact> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(invalid(
            "Choose a regular file, not a directory or symbolic link.",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    // The final component may change after the friendly preflight above. Refuse
    // to follow a replacement link, and never block on an unexpected FIFO.
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Err(invalid("Choose a regular file no larger than 512 MiB."));
    }
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "hprof" => {
            heap_summary(&mut reader, meta.len(), Duration::from_secs(3)).map(Artifact::Hprof)
        }
        "apk" | "aab" | "aar" | "jar" => {
            archive_summary(&mut reader, meta.len()).map(Artifact::Archive)
        }
        _ => Err(invalid("Supported files are HPROF, APK, AAB, AAR and JAR.")),
    }
}

/// Summarize the read-only descriptor already checked by the local server.
/// The worker is never given a device-supplied path.
#[cfg(unix)]
pub fn inspect_stdin() -> io::Result<Artifact> {
    use std::os::{fd::AsFd, unix::fs::MetadataExt};
    let input = io::stdin();
    let mut file = File::from(input.as_fd().try_clone_to_owned()?);
    let meta = file.metadata()?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > MAX_FILE_BYTES {
        return Err(invalid("Expected a private, bounded regular heap file."));
    }
    file.rewind()?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    // Return partial counts before the parent's 2.5 s process deadline. The
    // remaining half second belongs to the positional TypeScript fallback.
    heap_summary(&mut reader, meta.len(), Duration::from_secs(2)).map(Artifact::Hprof)
}

// Same summary semantics as server/src/heapDumps/hprofSummary.ts. The buffered reader
// can skip a large HEAP_DUMP_SEGMENT without copying the payload into memory.
fn heap_summary<R: Read + Seek>(
    reader: &mut BufReader<R>,
    size: u64,
    budget: Duration,
) -> io::Result<HeapSummary> {
    let start = Instant::now();
    let mut header = [0u8; 31];
    reader.read_exact(&mut header)?;
    let version = match &header[..19] {
        b"JAVA PROFILE 1.0.2\0" => "1.0.2",
        b"JAVA PROFILE 1.0.3\0" => "1.0.3",
        _ => return Err(invalid("Invalid HPROF header.")),
    };
    let id_size = u32::from_be_bytes(header[19..23].try_into().unwrap());
    let timestamp_ms = u64::from_be_bytes(header[23..31].try_into().unwrap());
    if !matches!(id_size, 4 | 8) || timestamp_ms > (1 << 53) - 1 {
        return Err(invalid("Invalid HPROF ID size or timestamp."));
    }
    let mut out = HeapSummary {
        version: version.into(),
        id_size,
        timestamp_ms,
        load_class_count: 0,
        utf8_count: 0,
        heap_dump_bytes: 0,
        complete: true,
    };
    let mut remaining = size
        .checked_sub(31)
        .ok_or_else(|| invalid("Truncated HPROF."))?;
    let mut records = 0usize;
    while remaining != 0 {
        if (records.is_multiple_of(256) || reader.buffer().len() < 9) && start.elapsed() >= budget {
            out.complete = false;
            break;
        }
        let mut record = [0u8; 9];
        reader.read_exact(&mut record)?;
        let len = u32::from_be_bytes(record[5..9].try_into().unwrap()) as u64;
        remaining = remaining
            .checked_sub(9 + len)
            .ok_or_else(|| invalid("Truncated HPROF record."))?;
        reader.seek_relative(len as i64)?;
        match record[0] {
            1 => out.utf8_count += 1,
            2 => out.load_class_count += 1,
            12 | 28 => out.heap_dump_bytes += len,
            _ => {}
        }
        records += 1;
    }
    Ok(out)
}

// Bound central directory work *before* constructing ZipArchive. Android artifacts use
// classic single-disk ZIP. ZIP64 and spanned archives need a different budget.
fn directory<R: Read + Seek>(reader: &mut R, size: u64) -> io::Result<(usize, u64)> {
    let len = size.min(22 + u16::MAX as u64);
    reader.seek(SeekFrom::End(-(len as i64)))?;
    let mut tail = vec![0; len as usize];
    reader.read_exact(&mut tail)?;
    let (i, record) = tail
        .windows(22)
        .enumerate()
        .rev()
        .find(|(i, w)| {
            w.starts_with(b"PK\x05\x06")
                && i + 22 + u16::from_le_bytes([w[20], w[21]]) as usize == tail.len()
        })
        .ok_or_else(|| invalid("Missing ZIP directory."))?;
    let count = u16::from_le_bytes([record[10], record[11]]) as usize;
    let bytes = u32::from_le_bytes(record[12..16].try_into().unwrap());
    let offset = u32::from_le_bytes(record[16..20].try_into().unwrap()) as u64;
    if record[4..8] != [0; 4]
        || record[8..10] != record[10..12]
        || count > MAX_ENTRIES
        || bytes > MAX_DIRECTORY_BYTES
        || offset + bytes as u64 != size - len + i as u64
        || (i >= 20 && tail[i - 20..i - 16] == *b"PK\x06\x07")
    {
        return Err(invalid("Unsupported or oversized ZIP directory."));
    }
    reader.rewind()?;
    Ok((count, offset))
}

fn archive_summary<R: Read + Seek>(reader: &mut R, bytes: u64) -> io::Result<ArchiveSummary> {
    let (count, offset) = directory(reader, bytes)?;
    let archive = ZipArchive::new(reader).map_err(|_| invalid("Invalid Android archive."))?;
    if archive.len() != count || archive.central_directory_start() != offset {
        return Err(invalid("Ambiguous ZIP directory."));
    }
    let mut summary = ArchiveSummary {
        bytes,
        files: 0,
        dex_files: 0,
        libraries: 0,
        compressed_bytes: 0,
        uncompressed_bytes: 0,
        largest: vec![],
    };
    for index in 0..archive.len() {
        let item = archive
            .by_index_data(index)
            .map_err(|_| invalid("Invalid ZIP entry."))?;
        if item.is_dir() {
            continue;
        }
        let packed = item.compressed_size();
        let size = item.size();
        if packed > bytes {
            return Err(invalid("Invalid ZIP entry size."));
        }
        summary.compressed_bytes += packed;
        summary.uncompressed_bytes = summary
            .uncompressed_bytes
            .checked_add(size)
            .ok_or_else(|| invalid("ZIP size overflow."))?;
        let name = item.name_raw();
        summary.files += 1;
        summary.dex_files += usize::from(name.ends_with(b".dex"));
        summary.libraries += usize::from(name.ends_with(b".so"));
        let pos = summary
            .largest
            .partition_point(|e| e.compressed_bytes >= packed);
        if pos < MAX_LARGEST {
            let name = String::from_utf8_lossy(&name[..name.len().min(1024)])
                .chars()
                .filter(|c| !c.is_control())
                .collect();
            summary.largest.insert(
                pos,
                Entry {
                    name,
                    compressed_bytes: packed,
                    uncompressed_bytes: size,
                },
            );
            summary.largest.truncate(MAX_LARGEST);
        }
    }
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    fn fixture() -> Vec<u8> {
        let mut data = b"JAVA PROFILE 1.0.3\0".to_vec();
        data.extend(4u32.to_be_bytes());
        data.extend(123456789u64.to_be_bytes());
        for (tag, len) in [(1, 5u32), (2, 3), (12, 70000), (28, 42), (99, 0)] {
            data.push(tag);
            data.extend([0u8; 4]);
            data.extend(len.to_be_bytes());
            data.resize(data.len() + len as usize, 7);
        }
        data
    }

    fn parse(data: &[u8]) -> io::Result<HeapSummary> {
        heap_summary(
            &mut BufReader::new(Cursor::new(data)),
            data.len() as u64,
            Duration::from_secs(3),
        )
    }

    #[test]
    fn heap_summary_skips_payloads_and_matches_server_fields() {
        let data = fixture();
        let out = parse(&data).unwrap();
        assert_eq!(
            serde_json::to_value(Artifact::Hprof(out)).unwrap(),
            serde_json::json!({
                "type":"hprof","version":"1.0.3","idSize":4,"timestampMs":123456789,
                "loadClassCount":1,"utf8Count":1,"heapDumpBytes":70042,"complete":true
            })
        );
        let mut v2 = data.clone();
        v2[17] = b'2';
        v2[22] = 8;
        assert_eq!(parse(&v2).unwrap().version, "1.0.2");
        let timed = heap_summary(
            &mut BufReader::new(Cursor::new(&data)),
            data.len() as u64,
            Duration::ZERO,
        )
        .unwrap();
        assert!(!timed.complete);
    }

    #[test]
    fn rejects_invalid_or_short_heap_records() {
        let data = fixture();
        for len in [0, 12, 32, 87, data.len() - 1, data.len() - 10] {
            assert!(parse(&data[..len]).is_err());
        }
        for idx in [0, 22, 23] {
            let mut bad = data.clone();
            bad[idx] = 255;
            assert!(parse(&bad).is_err());
        }
    }

    #[test]
    fn archive_inventory_is_bounded_and_does_not_extract_files() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for i in 0..45 {
            zip.start_file(
                format!("lib/arm64/{i}.so"),
                zip::write::SimpleFileOptions::default(),
            )
            .unwrap();
            zip.write_all(&vec![1; i]).unwrap();
        }
        zip.start_file("classes.dex", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&[2; 55]).unwrap();
        let mut data = zip.finish().unwrap().into_inner();
        let size = data.len() as u64;
        let summary = archive_summary(&mut Cursor::new(&data), size).unwrap();
        assert_eq!(
            (summary.dex_files, summary.libraries, summary.files),
            (1, 45, 46)
        );
        assert_eq!(summary.largest.len(), 32);
        assert_eq!(summary.largest[0].name, "classes.dex");
        let i = data.len() - 12;
        data[i..i + 2].copy_from_slice(&u16::MAX.to_le_bytes());
        assert!(archive_summary(&mut Cursor::new(data), size).is_err());
    }
}
