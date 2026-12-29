//! Read-only dashboard projection. Authorization and Room access remain on the
//! server and SDK. Discard responses for superseded reads or changed app links.
use crate::live::{Command, Session};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub serial: String,
    pub package_name: String,
    pub link: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsFile {
    pub name: String,
    pub backup_only: bool,
}
#[derive(Debug, Deserialize)]
pub struct Database {
    pub name: String,
    pub status: String,
}
#[derive(Debug, Deserialize)]
pub struct Catalog {
    pub prefs: Vec<PrefsFile>,
    pub databases: Vec<Database>,
    #[serde(rename = "prefsTruncated")]
    pub prefs_truncated: bool,
    #[serde(default)]
    pub untracked: usize,
}

#[derive(Debug, Deserialize)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub declared: String,
    pub pk: u32,
}
#[derive(Debug, Deserialize)]
pub struct Table {
    pub name: String,
    pub kind: String,
    pub columns: Vec<Column>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schema {
    pub tables: Vec<Table>,
    pub name: String,
    pub tables_truncated: bool,
}

#[derive(Debug)]
pub struct Grid {
    pub name: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Cell>>,
    pub next: Option<String>,
    pub truncated: bool,
    pub table: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Cell {
    pub t: String,
    #[serde(default)]
    pub v: Value,
    pub complete: Option<bool>,
    pub size: Option<usize>,
    pub preview: Option<String>,
    pub bits: Option<String>,
}

impl Cell {
    pub fn display(&self) -> String {
        let base = match self.t.as_str() {
            "redacted" => self.preview.clone().unwrap_or_else(|| "[redacted]".into()),
            "null" => "NULL".into(),
            "blob" => format!("<{} bytes>", self.size.unwrap_or(0)),
            _ => match &self.v {
                Value::String(v) => v.clone(),
                value => value.to_string(),
            },
        };
        if self.complete == Some(false) {
            format!("{base} … [partial]")
        } else {
            base
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    key: String,
    key_length: Option<usize>,
    value: Cell,
}
#[derive(Debug, Deserialize)]
struct Row {
    cells: Vec<Cell>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    table: String,
    columns: Vec<String>,
    rows: Vec<Row>,
    next_cursor: Option<String>,
    truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Read {
    List,
    Prefs(String),
    Schema(String),
    Table(String),
    Next,
}

#[derive(Default, Debug)]
pub struct Browser {
    pub catalog: Option<Catalog>,
    pub schema: Option<Schema>,
    pub grid: Option<Grid>,
    pub error: Option<String>,
    pub selected: Option<(usize, usize)>,
    pub first_column: usize,
    target: Option<Target>,
    pending: Option<(u32, Instant, Read)>,
    sequence: u32,
}

impl Browser {
    pub fn clear(&mut self) {
        *self = Self {
            sequence: self.sequence,
            ..Default::default()
        };
    }
    pub fn waiting(&self) -> bool {
        self.pending.is_some()
    }
    pub fn expire(&mut self) -> bool {
        if self
            .pending
            .as_ref()
            .is_some_and(|(_, start, _)| start.elapsed() > Duration::from_secs(12))
        {
            self.fail("Read timed out. Refresh the source list.");
            return true;
        }
        false
    }
    pub fn fail(&mut self, message: &str) {
        self.clear();
        self.error = Some(message.chars().take(320).collect());
    }

    pub fn begin(&mut self, action: Read) -> Option<Command> {
        if self.waiting() {
            return None;
        }
        self.sequence = (self.sequence % 2_147_483_647) + 1;
        let request_id = self.sequence;
        let (action, cursor) = if action == Read::Next {
            let grid = self.grid.as_ref()?;
            let next = grid.next.clone()?;
            (
                match &grid.table {
                    Some(t) => Read::Table(t.clone()),
                    None => Read::Prefs(grid.name.clone()),
                },
                Some(next),
            )
        } else {
            (action, None)
        };
        let command = match &action {
            Read::List => {
                self.clear();
                Command::StorageList { request_id }
            }
            Read::Prefs(name) => {
                if !self.catalog.as_ref()?.prefs.iter().any(|p| p.name == *name) {
                    return None;
                }
                self.schema = None;
                let mut read = json!({"store":"prefs","name":name,"limit":50});
                if let Some(token) = cursor {
                    read["cursor"] = Value::String(token);
                }
                Command::StorageRead { request_id, read }
            }
            Read::Schema(name) => {
                if !self
                    .catalog
                    .as_ref()?
                    .databases
                    .iter()
                    .any(|d| d.name == *name && d.status == "ok")
                {
                    return None;
                }
                self.schema = None;
                Command::StorageRead {
                    request_id,
                    read: json!({"store":"db","name":name}),
                }
            }
            Read::Table(name) => {
                let schema = self.schema.as_ref()?;
                if !schema.tables.iter().any(|t| t.name == *name) {
                    return None;
                }
                let mut page = json!({"table":name,"limit":25});
                if let Some(token) = cursor {
                    page["cursor"] = Value::String(token);
                }
                Command::StorageRead {
                    request_id,
                    read: json!({"store":"db","name":schema.name,"pages":[page]}),
                }
            }
            Read::Next => return None,
        };
        self.grid = None;
        self.selected = None;
        self.first_column = 0;
        self.error = None;
        self.pending = Some((request_id, Instant::now(), action));
        Some(command)
    }

    pub fn receive(&mut self, id: u32, data: Value, session: &Session) {
        if self.pending.as_ref().is_none_or(|(key, _, _)| *key != id) {
            return;
        }
        let Some((_, _, read)) = self.pending.take() else {
            return;
        };
        if data["ok"] != true {
            self.fail(data["message"].as_str().unwrap_or("Storage read refused."));
            return;
        }
        let Ok(target) = serde_json::from_value::<Target>(data["target"].clone()) else {
            self.fail("Missing storage target.");
            return;
        };
        if !session.active()
            || session.serial.as_ref() != Some(&target.serial)
            || session.package_name.as_ref() != Some(&target.package_name)
            || self
                .target
                .as_ref()
                .is_some_and(|previous| previous != &target)
        {
            self.fail("The app link changed. Reload sources.");
            return;
        }
        self.target = Some(target);
        if self.accept(read, data).is_none() {
            self.fail("Unexpected storage response. Reload sources.");
        }
    }

    fn accept(&mut self, read: Read, mut data: Value) -> Option<()> {
        match read {
            Read::List if data["kind"] == "list" => {
                self.catalog = Some(serde_json::from_value(data).ok()?);
            }
            Read::Prefs(name) if data["kind"] == "prefs" && data["name"] == name => {
                let entries = serde_json::from_value::<Vec<Entry>>(data["entries"].take()).ok()?;
                let rows = entries
                    .into_iter()
                    .map(|e| {
                        vec![
                            Cell {
                                t: "key".into(),
                                v: Value::String(e.key),
                                complete: e.key_length.map(|_| false),
                                size: None,
                                preview: None,
                                bits: None,
                            },
                            e.value,
                        ]
                    })
                    .collect();
                self.grid = Some(Grid {
                    name,
                    columns: vec!["Key".into(), "Value".into()],
                    rows,
                    next: data["nextCursor"].as_str().map(String::from),
                    truncated: data["truncated"].as_bool()?,
                    table: None,
                });
            }
            Read::Schema(name) if data["kind"] == "schema" && data["name"] == name => {
                self.schema = Some(serde_json::from_value(data).ok()?);
            }
            Read::Table(table)
                if data["kind"] == "pages" && data["name"] == self.schema.as_ref()?.name =>
            {
                let mut pages = serde_json::from_value::<Vec<Page>>(data["pages"].take()).ok()?;
                if pages.len() != 1 {
                    return None;
                }
                let page = pages.pop()?;
                if page.table != table
                    || page
                        .rows
                        .iter()
                        .any(|r| r.cells.len() != page.columns.len())
                {
                    return None;
                }
                self.grid = Some(Grid {
                    name: self.schema.as_ref()?.name.clone(),
                    table: Some(table),
                    columns: page.columns,
                    rows: page.rows.into_iter().map(|r| r.cells).collect(),
                    next: page.next_cursor,
                    truncated: page.truncated,
                });
            }
            _ => return None,
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn current() -> Session {
        Session {
            status: "running".into(),
            serial: Some("emulator-5724".into()),
            package_name: Some("com.example".into()),
            ..Default::default()
        }
    }
    fn target(link: u32) -> Value {
        json!({"serial":"emulator-5724","packageName":"com.example","link":link})
    }
    fn listing() -> Value {
        json!({"ok":true,"kind":"list","target":target(1),"prefs":[{"name":"demo","backupOnly":false}],"databases":[],"prefsTruncated":false})
    }
    fn prefs(link: u32) -> Value {
        json!({"ok":true,"kind":"prefs","name":"demo","target":target(link),"entries":[{"key":"id","value":{"t":"long","v":"9223372036854775807"}}],"truncated":false,"nextCursor":"c1.0123456789abcdef0123456789abcdef"})
    }

    #[test]
    fn stale_or_retargeted_responses_do_not_surface_data() {
        let mut b = Browser::default();
        b.begin(Read::List).unwrap();
        b.clear();
        b.begin(Read::List).unwrap();
        b.receive(1, listing(), &current());
        assert!(b.catalog.is_none() && b.waiting());
        b.receive(2, listing(), &current());
        assert!(b.begin(Read::Prefs("unknown".into())).is_none());
        let cmd = b.begin(Read::Prefs("demo".into())).unwrap();
        let id = serde_json::to_value(cmd).unwrap()["requestId"]
            .as_u64()
            .unwrap() as u32;
        b.receive(id, prefs(2), &current());
        assert!(b.grid.is_none() && b.catalog.is_none() && b.error.is_some());
    }

    #[test]
    fn preserves_precision_redaction_and_opaque_cursor() {
        let mut b = Browser::default();
        b.begin(Read::List).unwrap();
        b.receive(1, listing(), &current());
        b.begin(Read::Prefs("demo".into())).unwrap();
        assert!(b.begin(Read::List).is_none());
        b.receive(2, prefs(1), &current());
        assert_eq!(
            b.grid.as_ref().unwrap().rows[0][1].display(),
            "9223372036854775807"
        );
        let next = serde_json::to_value(b.begin(Read::Next).unwrap()).unwrap();
        assert_eq!(next["read"]["cursor"], prefs(1)["nextCursor"]);
        assert!(b.grid.is_none());
        let hidden: Cell =
            serde_json::from_value(json!({"t":"redacted","v":"do not show"})).unwrap();
        assert_eq!(hidden.display(), "[redacted]");
    }
}
